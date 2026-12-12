package server_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

const (
	snapshotList = "/api/v1/imports/snapshots"
	originalFile = "/api/v1/imports/22222222-2222-2222-2222-222222222222/original.xlsx"
	xlsxType     = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
)

func TestSnapshotArchiveRequiresAdmin(t *testing.T) {
	env := newTestEnv(t)
	operator := env.login(t, "operator")
	for _, path := range []string{snapshotList, originalFile} {
		for _, tt := range []struct {
			token string
			want  int
		}{
			{"", http.StatusUnauthorized},
			{operator, http.StatusForbidden},
		} {
			r := httptest.NewRequest(http.MethodGet, path, http.NoBody)
			if tt.token != "" {
				r.Header.Set("Authorization", "Bearer "+tt.token)
			}
			r.Header.Set("X-User-Role", "ADMIN")
			r.Header.Set("X-User-Id", "33333333-3333-3333-3333-333333333333")
			w := httptest.NewRecorder()
			env.handler.ServeHTTP(w, r)
			if w.Code != tt.want {
				t.Fatalf("%s: status = %d, want %d", path, w.Code, tt.want)
			}
		}
	}
	if len(env.importAPI.paths) != 0 {
		t.Fatalf("rejected requests reached Import API: %v", env.importAPI.paths)
	}
}

func TestSnapshotArchiveProxy(t *testing.T) {
	const list = `{"page":2,"page_size":5,"total":3,"items":[]}`
	const file = "PK\x03\x04\x00\xff\x00"
	const disposition = `attachment; filename="snapshot.xlsx"; filename*=UTF-8''%D0%A1%D1%80%D0%B5%D0%B7.xlsx`
	env := newTestEnvWithHandlers(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Set-Cookie", "upstream=private")
		w.Header().Set("Location", "https://private.invalid/")
		w.Header().Set("Cache-Control", "public")
		switch r.URL.RequestURI() {
		case "/internal/v1/imports/snapshots?page=2&page_size=5":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(list))
		case "/internal/v1/imports/22222222-2222-2222-2222-222222222222/original.xlsx":
			w.Header().Set("Content-Type", xlsxType)
			w.Header().Set("Content-Disposition", disposition)
			_, _ = w.Write([]byte(file))
		default:
			t.Errorf("unexpected import URL: %s", r.URL)
		}
	}), nil)
	token := env.login(t, "admin")
	admin, err := env.tokens.Verify(token)
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		path, body, contentType, disposition string
	}{
		{snapshotList + "?page=2&page_size=5", list, "application/json", ""},
		{originalFile, file, xlsxType, disposition},
	} {
		r := httptest.NewRequest(http.MethodGet, tt.path, http.NoBody)
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Cookie", "session=private")
		r.Header.Set("X-User-Id", "spoofed")
		r.Header.Set("X-User-Role", "OPERATOR")
		w := httptest.NewRecorder()
		env.handler.ServeHTTP(w, r)
		if w.Code != http.StatusOK || w.Body.String() != tt.body {
			t.Fatalf("%s: status = %d, body = %q", tt.path, w.Code, w.Body.String())
		}
		h := w.Header()
		if h.Get("Content-Type") != tt.contentType || h.Get("Content-Disposition") != tt.disposition ||
			h.Get("Cache-Control") != "no-store" || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("Location") != "" || h.Get("Set-Cookie") != "" {
			t.Fatalf("%s: invalid response headers: %v", tt.path, h)
		}
		sent := env.importAPI.lastHeader()
		if sent.Get("X-User-Id") != admin.UserID.String() || sent.Get("X-User-Role") != "ADMIN" ||
			sent.Get("Authorization") != "" || sent.Get("Cookie") != "" {
			t.Fatal("invalid headers sent to Import API")
		}
	}
}
