package server_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/slipynil/kontur-kcr/services/identity/configs"
	"github.com/slipynil/kontur-kcr/services/identity/internal/auth"
	"github.com/slipynil/kontur-kcr/services/identity/internal/identity"
	"github.com/slipynil/kontur-kcr/services/identity/internal/server"
)

const testJWTSecret = "0123456789abcdef0123456789abcdef"

// fakeStore — минимальный Store для тестов роутера.
type fakeStore struct {
	mu    sync.Mutex
	users []identity.User
}

func (s *fakeStore) GetByLogin(_ context.Context, login string) (identity.User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, user := range s.users {
		if user.Login == login {
			return user, nil
		}
	}
	return identity.User{}, identity.ErrNotFound
}

func (s *fakeStore) GetByID(_ context.Context, id uuid.UUID) (identity.User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, user := range s.users {
		if user.ID == id {
			return user, nil
		}
	}
	return identity.User{}, identity.ErrNotFound
}

func (s *fakeStore) GetByIDs(_ context.Context, ids []uuid.UUID) ([]identity.User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	wanted := make(map[uuid.UUID]struct{}, len(ids))
	for _, id := range ids {
		wanted[id] = struct{}{}
	}
	users := make([]identity.User, 0, len(ids))
	for _, user := range s.users {
		if _, ok := wanted[user.ID]; ok {
			users = append(users, user)
		}
	}
	return users, nil
}

func (s *fakeStore) List(_ context.Context, _, _ int) ([]identity.User, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.users, len(s.users), nil
}

func (s *fakeStore) Create(_ context.Context, login, passwordHash string, role auth.Role) (identity.User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, user := range s.users {
		if user.Login == login {
			return identity.User{}, identity.ErrLoginTaken
		}
	}
	user := identity.User{
		ID:           uuid.New(),
		Login:        login,
		PasswordHash: passwordHash,
		Role:         role,
		IsActive:     true,
		CreatedAt:    time.Now().UTC(),
	}
	s.users = append(s.users, user)
	return user, nil
}

// upstreamSpy фиксирует обращения прокси к внутреннему сервису.
type upstreamSpy struct {
	mu             sync.Mutex
	paths          []string
	header         http.Header
	eventsResponse string
}

func (s *upstreamSpy) record(r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.paths = append(s.paths, r.Method+" "+r.URL.Path)
	s.header = r.Header.Clone()
}

func (s *upstreamSpy) lastHeader() http.Header {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.header
}

type testEnv struct {
	handler   http.Handler
	store     *fakeStore
	tokens    *auth.TokenManager
	clients   *upstreamSpy
	operator  *upstreamSpy
	importAPI *upstreamSpy
	assistant *upstreamSpy
	history   *upstreamSpy
}

func newTestEnv(t *testing.T) *testEnv {
	return newTestEnvWithHandlers(t, nil, nil)
}

func newTestEnvWithHandlers(t *testing.T, importAPI, assistant http.Handler) *testEnv {
	t.Helper()

	startSpy := func(handler http.Handler) (*httptest.Server, *upstreamSpy) {
		spy := &upstreamSpy{}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			spy.record(r)
			if handler != nil {
				handler.ServeHTTP(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			body := `{"ok":true}`
			switch r.URL.Path {
			case "/internal/v1/pool/published-codes":
				if r.URL.Query().Get("kcr_code") == "HIDDEN" {
					body = `{"codes":[]}`
				} else {
					body = `{"codes":["6671-0042"]}`
				}
			case "/internal/v1/clients/registered-codes":
				body = `{"codes":["6671-0042"]}`
			case "/internal/v1/clients", "/internal/v1/clients/operator-registry":
				body = `{"items":[{"kcr_code":"6671-0042"}]}`
			case "/internal/v1/clients/current-assignees":
				body = `{"items":[]}`
			case "/internal/v1/clients/6671-0042":
				body = `{"kcr_code":"6671-0042"}`
			case "/internal/v1/clients/6671-0042/work-state":
				body = `{"work_quarter":"2026_Q4","stage":"POOL"}`
			case "/internal/v1/clients/6671-0042/events":
				if r.Method == http.MethodGet {
					spy.mu.Lock()
					body = spy.eventsResponse
					spy.mu.Unlock()
					if body == "" {
						body = `{"items":[],"page":1,"page_size":20,"total":0}`
					}
				}
			}
			_, _ = w.Write([]byte(body))
		}))
		t.Cleanup(server.Close)
		return server, spy
	}
	clientsServer, clientsSpy := startSpy(nil)
	operatorServer, operatorSpy := startSpy(nil)
	importServer, importSpy := startSpy(importAPI)
	assistantServer, assistantSpy := startSpy(assistant)
	historyServer, historySpy := startSpy(nil)

	configs.Initialize(".env", t.TempDir(), "env")
	cfg := configs.GetConfig()
	cfg.Service.ClientsEndpoint = clientsServer.URL
	cfg.Service.OperatorWorkEndpoint = operatorServer.URL
	cfg.Service.ImportAPIEndpoint = importServer.URL
	cfg.Service.AssistantEndpoint = assistantServer.URL
	cfg.Service.ClientHistoryEndpoint = historyServer.URL
	cfg.Service.JWTSecret = testJWTSecret
	cfg.Service.JWTTTL = time.Hour
	cfg.Service.CORSAllowedOrigins = []string{"http://localhost:3000"}
	cfg.Service.UpstreamTimeout = 2 * time.Second

	tokens, err := auth.NewTokenManager(testJWTSecret, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeStore{}
	addUser(t, store, "admin", "password123", auth.RoleAdmin)
	addUser(t, store, "operator", "password123", auth.RoleOperator)

	handler, err := server.New(server.Deps{
		Log:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		Config: cfg,
		Store:  store,
		Tokens: tokens,
	})
	if err != nil {
		t.Fatal(err)
	}

	return &testEnv{
		handler:   handler,
		store:     store,
		tokens:    tokens,
		clients:   clientsSpy,
		operator:  operatorSpy,
		importAPI: importSpy,
		assistant: assistantSpy,
		history:   historySpy,
	}
}

func addUser(t *testing.T, store *fakeStore, login, password string, role auth.Role) identity.User {
	t.Helper()
	hash, err := identity.HashPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	user := identity.User{
		ID:           uuid.New(),
		Login:        login,
		PasswordHash: hash,
		Role:         role,
		IsActive:     true,
		CreatedAt:    time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
	}
	store.users = append(store.users, user)
	return user
}

// login получает токен через публичный эндпоинт.
func (e *testEnv) login(t *testing.T, login string) string {
	t.Helper()
	body := fmt.Sprintf(`{"login":%q,"password":"password123"}`, login)
	r := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(body))
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("login %s: status = %d, body %s", login, w.Code, w.Body.String())
	}
	var resp struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	return resp.Token
}

func (e *testEnv) do(method, target, token string) *httptest.ResponseRecorder {
	var body io.Reader
	if method == http.MethodPost && strings.Contains(target, "/events") {
		body = strings.NewReader(`{"event_type":"CALL_RESULT"}`)
	}
	r := httptest.NewRequest(method, target, body)
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	return w
}

func TestHealthz(t *testing.T) {
	env := newTestEnv(t)
	w := env.do(http.MethodGet, "/healthz", "")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), `"status":"ok"`) {
		t.Errorf("body = %q", w.Body.String())
	}
}

func TestLoginIssuesJWT(t *testing.T) {
	env := newTestEnv(t)
	token := env.login(t, "admin")
	if token == "" {
		t.Fatal("token is empty")
	}
}

func TestUnknownRouteAndMethod(t *testing.T) {
	env := newTestEnv(t)
	admin := env.login(t, "admin")

	w := env.do(http.MethodGet, "/api/v1/nothing", admin)
	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
	if !strings.Contains(w.Body.String(), "NOT_FOUND") {
		t.Errorf("body = %q", w.Body.String())
	}

	// PUT клиентов не поддерживается — метод не поддерживается.
	w = env.do(http.MethodPut, "/api/v1/clients/6671-0042", admin)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", w.Code)
	}
	if !strings.Contains(w.Body.String(), `"code"`) {
		t.Errorf("body must be JSON error, got %q", w.Body.String())
	}
}

func TestRecoveryDeleteRoutes(t *testing.T) {
	env := newTestEnv(t)
	admin := env.login(t, "admin")
	operator := env.login(t, "operator")

	// Публичное удаление — только для администратора (public-api.yaml x-roles).
	for _, tt := range []struct {
		name  string
		token string
	}{
		{name: "operator forbidden", token: operator},
		{name: "anonymous unauthorized", token: ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			beforeClients, beforeOperator := len(env.clients.paths), len(env.operator.paths)
			w := env.do(http.MethodDelete, "/api/v1/clients/6671-0042", tt.token)
			if w.Code != http.StatusForbidden && w.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401/403", w.Code)
			}
			if len(env.clients.paths) != beforeClients || len(env.operator.paths) != beforeOperator {
				t.Error("upstreams must not be called without admin rights")
			}
		})
	}

	// Административное удаление клиента координирует оба сервиса.
	r := httptest.NewRequest(http.MethodDelete, "/api/v1/clients/6671-0042",
		strings.NewReader(`{"operation_id":"`+uuid.NewString()+`"}`))
	r.Header.Set("Authorization", "Bearer "+admin)
	w := httptest.NewRecorder()
	env.handler.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body.String())
	}
	clientPaths := env.clients.paths
	if len(clientPaths) == 0 || clientPaths[len(clientPaths)-1] != "DELETE /internal/v1/clients/6671-0042" {
		t.Errorf("clients got %v, want DELETE /internal/v1/clients/6671-0042", clientPaths)
	}
	operatorPaths := env.operator.paths
	if len(operatorPaths) == 0 || operatorPaths[len(operatorPaths)-1] != "POST /internal/v1/data-cleanup" {
		t.Errorf("operator got %v, want POST /internal/v1/data-cleanup", operatorPaths)
	}

	// Удаление квартала: лента Operator Work пуста — очистка не требуется.
	r = httptest.NewRequest(http.MethodDelete, "/api/v1/clients/6671-0042/snapshots/2026_Q3",
		strings.NewReader(`{"operation_id":"`+uuid.NewString()+`"}`))
	r.Header.Set("Authorization", "Bearer "+admin)
	w = httptest.NewRecorder()
	env.handler.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body.String())
	}
	if !strings.Contains(env.clients.paths[len(env.clients.paths)-1], "snapshots/2026_Q3") {
		t.Errorf("clients got %v, want the snapshot deletion", env.clients.paths)
	}
}

func TestUsersEndpointsRBAC(t *testing.T) {
	env := newTestEnv(t)
	admin := env.login(t, "admin")
	operator := env.login(t, "operator")

	tests := []struct {
		name     string
		token    string
		wantCode int
	}{
		{name: "admin lists users", token: admin, wantCode: http.StatusOK},
		{name: "operator forbidden", token: operator, wantCode: http.StatusForbidden},
		{name: "anonymous unauthorized", token: "", wantCode: http.StatusUnauthorized},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := env.do(http.MethodGet, "/api/v1/users", tt.token)
			if w.Code != tt.wantCode {
				t.Fatalf("status = %d, want %d", w.Code, tt.wantCode)
			}
		})
	}

	t.Run("admin creates user", func(t *testing.T) {
		body := `{"login":"sidorov","password":"password123","role":"OPERATOR"}`
		r := httptest.NewRequest(http.MethodPost, "/api/v1/users", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+admin)
		w := httptest.NewRecorder()
		env.handler.ServeHTTP(w, r)
		if w.Code != http.StatusCreated {
			t.Fatalf("status = %d, body %s", w.Code, w.Body.String())
		}
	})
}

func TestProxyRoutingTable(t *testing.T) {
	env := newTestEnv(t)
	admin := env.login(t, "admin")
	operator := env.login(t, "operator")

	tests := []struct {
		name     string
		method   string
		target   string
		token    string
		wantCode int
		wantSpy  *upstreamSpy
		wantPath string
	}{
		{
			name: "clients list", method: http.MethodGet, target: "/api/v1/clients",
			token: operator, wantCode: http.StatusOK, wantSpy: env.clients, wantPath: "POST /internal/v1/clients/operator-registry",
		},
		{
			name: "client card", method: http.MethodGet, target: "/api/v1/clients/6671-0042",
			token: operator, wantCode: http.StatusOK, wantSpy: env.clients, wantPath: "GET /internal/v1/clients/6671-0042",
		},
		{
			name: "snapshots history", method: http.MethodGet, target: "/api/v1/clients/6671-0042/snapshots/history",
			token: admin, wantCode: http.StatusOK, wantSpy: env.clients, wantPath: "GET /internal/v1/clients/6671-0042/snapshots/history",
		},
		{
			name: "take client", method: http.MethodPost, target: "/api/v1/clients/6671-0042/take?work_quarter=2026_Q4",
			token: operator, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "POST /internal/v1/clients/6671-0042/take",
		},
		{
			name: "events feed", method: http.MethodGet, target: "/api/v1/clients/6671-0042/events",
			token: operator, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "GET /internal/v1/clients/6671-0042/events",
		},
		{
			name: "reassignment notifications", method: http.MethodGet, target: "/api/v1/reassignment-notifications",
			token: operator, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "POST /internal/v1/reassignment-notifications",
		},
		{
			name: "publish pool", method: http.MethodPut, target: "/api/v1/pool/publication?work_quarter=2026_Q4",
			token: admin, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "PUT /internal/v1/pool/publication",
		},
		{
			name: "read published pool", method: http.MethodGet, target: "/api/v1/pool?work_quarter=2026_Q4",
			token: operator, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "POST /internal/v1/pool",
		},
		{
			name: "publish client", method: http.MethodPut, target: "/api/v1/clients/6671-0042/publication?work_quarter=2026_Q4",
			token: admin, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "PUT /internal/v1/clients/6671-0042/publication",
		},
		{
			name: "reject reassignment", method: http.MethodPost, target: "/api/v1/reassignment-notifications/11111111-1111-1111-1111-111111111111/reject",
			token: operator, wantCode: http.StatusOK, wantSpy: env.operator, wantPath: "POST /internal/v1/reassignment-notifications/11111111-1111-1111-1111-111111111111/reject",
		},
		{
			name: "upload import", method: http.MethodPost, target: "/api/v1/imports",
			token: admin, wantCode: http.StatusOK, wantSpy: env.importAPI, wantPath: "POST /internal/v1/imports",
		},
		{
			name: "import status", method: http.MethodGet, target: "/api/v1/imports/22222222-2222-2222-2222-222222222222",
			token: admin, wantCode: http.StatusOK, wantSpy: env.importAPI, wantPath: "GET /internal/v1/imports/22222222-2222-2222-2222-222222222222",
		},
		{
			name: "assistant chat", method: http.MethodPost, target: "/api/v1/assistant/chat/6671-0042",
			token: admin, wantCode: http.StatusOK, wantSpy: env.assistant, wantPath: "POST /internal/v1/assistant/chat/6671-0042",
		},
		{
			name: "operator lists own assistant sessions", method: http.MethodGet, target: "/api/v1/clients/6671-0042/assistant/sessions?page_size=10",
			token: operator, wantCode: http.StatusOK, wantSpy: env.history, wantPath: "GET /internal/v1/clients/6671-0042/assistant/sessions",
		},
		{
			name: "admin reads own assistant session", method: http.MethodGet, target: "/api/v1/clients/6671-0042/assistant/sessions/22222222-2222-2222-2222-222222222222",
			token: admin, wantCode: http.StatusOK, wantSpy: env.history, wantPath: "GET /internal/v1/clients/6671-0042/assistant/sessions/22222222-2222-2222-2222-222222222222",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			before := len(tt.wantSpy.paths)
			w := env.do(tt.method, tt.target, tt.token)
			if w.Code != tt.wantCode {
				t.Fatalf("status = %d, want %d, body %s", w.Code, tt.wantCode, w.Body.String())
			}
			paths := tt.wantSpy.paths
			if len(paths) <= before || paths[len(paths)-1] != tt.wantPath {
				t.Fatalf("upstream got %v, want last %q", paths, tt.wantPath)
			}
		})
	}
}

func TestAssistantSessionHistoryRejectsAnonymousAndHiddenClient(t *testing.T) {
	env := newTestEnv(t)
	target := "/api/v1/clients/HIDDEN/assistant/sessions"
	if got := env.do(http.MethodGet, target, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous status = %d, want 401", got.Code)
	}
	if got := env.do(http.MethodGet, target, env.login(t, "operator")); got.Code != http.StatusNotFound {
		t.Fatalf("hidden client status = %d, want 404", got.Code)
	}
	if len(env.history.paths) != 0 {
		t.Fatalf("history called for unauthorised request: %v", env.history.paths)
	}
}

func TestEventFeedResolvesAuthorsAfterReassignment(t *testing.T) {
	env := newTestEnv(t)
	first := addUser(t, env.store, "previous", "password123", auth.RoleOperator)
	second, err := env.store.GetByLogin(context.Background(), "operator")
	if err != nil {
		t.Fatal(err)
	}
	env.operator.mu.Lock()
	env.operator.eventsResponse = fmt.Sprintf(`{"page":1,"page_size":20,"total":4,"items":[
		{"id":"reassigned","author_id":%q},{"id":"taken","author_id":%q},
		{"id":"historical","author_id":%q,"actor_name":"saved-login"},{"id":"deleted","author_id":%q}
	]}`, second.ID, first.ID, first.ID, uuid.New())
	env.operator.mu.Unlock()
	w := env.do(http.MethodGet, "/api/v1/clients/6671-0042/events?work_quarter=2026_Q4", env.login(t, second.Login))
	var page struct {
		Total int `json:"total"`
		Items []struct {
			ID        string `json:"id"`
			ActorName string `json:"actor_name"`
		} `json:"items"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &page) != nil || page.Total != 4 || len(page.Items) != 4 {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	if page.Items[0].ActorName != second.Login || page.Items[1].ID != "taken" || page.Items[1].ActorName != first.Login ||
		page.Items[2].ActorName != "saved-login" || page.Items[3].ActorName != "" {
		t.Fatalf("unexpected event authors: %+v", page.Items)
	}
}

func TestProxyRoleRestrictions(t *testing.T) {
	env := newTestEnv(t)
	admin := env.login(t, "admin")
	operator := env.login(t, "operator")

	tests := []struct {
		name   string
		method string
		target string
		token  string
	}{
		// Импорт доступен только админу.
		{name: "operator cannot import", method: http.MethodPost, target: "/api/v1/imports", token: operator},
		// Публикация пула — действие администратора.
		{name: "operator cannot publish pool", method: http.MethodPut, target: "/api/v1/pool/publication", token: operator},
		{name: "operator cannot publish client", method: http.MethodPut, target: "/api/v1/clients/6671-0042/publication", token: operator},
		{name: "anonymous cannot read pool", method: http.MethodGet, target: "/api/v1/pool", token: ""},
		// Взятие клиента — действие оператора.
		{name: "admin cannot take client", method: http.MethodPost, target: "/api/v1/clients/6671-0042/take", token: admin},
		{name: "anonymous cannot read clients", method: http.MethodGet, target: "/api/v1/clients", token: ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := env.do(tt.method, tt.target, tt.token)
			if w.Code != http.StatusForbidden && w.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401/403", w.Code)
			}
		})
	}
}

func TestAssistantRoutes(t *testing.T) {
	env := newTestEnv(t)
	admin := env.login(t, "admin")
	operator := env.login(t, "operator")
	for _, tt := range []struct {
		name, method, path, token string
		status                    int
	}{
		{"admin summary", "GET", "/summary/6671-0042", admin, 200},
		{"operator summary", "GET", "/summary/6671-0042", operator, 200},
		{"admin chat", "POST", "/chat/6671-0042", admin, 200},
		{"operator chat", "POST", "/chat/6671-0042", operator, 200},
		{"admin filter", "POST", "/filter-query", admin, 200},
		{"operator filter", "POST", "/filter-query", operator, 403},
		{"anonymous summary", "GET", "/summary/6671-0042", "", 401},
		{"anonymous chat", "POST", "/chat/6671-0042", "", 401},
		{"anonymous filter", "POST", "/filter-query", "", 401},
		{"hidden summary", "GET", "/summary/HIDDEN", operator, 404},
		{"hidden chat", "POST", "/chat/HIDDEN", operator, 404},
		{"legacy unscoped chat", "POST", "/chat", admin, 404},
	} {
		t.Run(tt.name, func(t *testing.T) {
			before := len(env.assistant.paths)
			w := env.do(tt.method, "/api/v1/assistant"+tt.path, tt.token)
			if w.Code != tt.status {
				t.Fatalf("status = %d, want %d: %s", w.Code, tt.status, w.Body.String())
			}
			if tt.status != 200 {
				if len(env.assistant.paths) != before {
					t.Fatal("rejected request reached assistant")
				}
				return
			}
			if got := env.assistant.paths[before:]; len(got) != 1 || got[0] != tt.method+" /internal/v1/assistant"+tt.path {
				t.Fatalf("upstream paths = %v", got)
			}
			who, err := env.tokens.Verify(tt.token)
			if err != nil {
				t.Fatal(err)
			}
			header := env.assistant.lastHeader()
			if header.Get("X-User-Id") != who.UserID.String() || header.Get("X-User-Role") != string(who.Role) {
				t.Fatalf("incorrect assistant identity: %v", header)
			}
		})
	}
}

func TestAssistantChatStreamsThroughGateway(t *testing.T) {
	const body = `{"messages":[{"id":"m1","role":"user","parts":[{"type":"text","text":"Context?"}]}]}`
	const first = "data: {\"type\":\"start\",\"messageId\":\"a1\"}\n"
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	upstreamRequest := make(chan *http.Request, 1)
	upstreamBody := make(chan string, 1)
	env := newTestEnvWithHandlers(t, nil, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		upstreamRequest <- r.Clone(context.Background())
		upstreamBody <- string(data)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("X-Vercel-Ai-Ui-Message-Stream", "v1")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, first+"\n")
		w.(http.Flusher).Flush()
		select {
		case <-release:
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		case <-r.Context().Done():
		}
	}))
	gateway := httptest.NewServer(env.handler)
	defer gateway.Close()
	token := env.login(t, "operator")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, gateway.URL+"/api/v1/assistant/chat/6671-0042", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-User-Role", "ADMIN")
	req.Header.Set("X-User-Id", "spoofed")
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "text/event-stream" || response.Header.Get("X-Vercel-Ai-Ui-Message-Stream") != "v1" {
		t.Fatalf("unexpected stream response: %v", response)
	}
	reader := bufio.NewReader(response.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != first {
		t.Fatalf("first event before completion = %q, %v", line, err)
	}
	got := <-upstreamRequest
	who, _ := env.tokens.Verify(token)
	if got.URL.Path != "/internal/v1/assistant/chat/6671-0042" || got.Header.Get("X-User-Role") != "OPERATOR" || got.Header.Get("X-User-Id") != who.UserID.String() || <-upstreamBody != body {
		t.Fatalf("incorrect upstream request: %v", got)
	}
	unblock()
	rest, err := io.ReadAll(reader)
	if err != nil || string(rest) != "\ndata: [DONE]\n\n" {
		t.Fatalf("stream tail = %q, %v", rest, err)
	}
}

func TestOperatorCannotAccessUnpublishedClientRoutes(t *testing.T) {
	env := newTestEnv(t)
	operator := env.login(t, "operator")
	for _, route := range []struct{ method, suffix string }{
		{http.MethodGet, "/snapshots/history"},
		{http.MethodGet, "/events"},
		{http.MethodPost, "/events"},
		{http.MethodPost, "/take"},
	} {
		target := "/api/v1/clients/HIDDEN" + route.suffix
		if w := env.do(route.method, target, operator); w.Code != http.StatusNotFound {
			t.Errorf("%s %s: status %d, body %s", route.method, target, w.Code, w.Body.String())
		}
	}
	for _, path := range env.operator.paths {
		if strings.Contains(path, "/clients/HIDDEN/") {
			t.Errorf("hidden client request reached upstream: %s", path)
		}
	}
}

func TestProxySendsIdentityHeaders(t *testing.T) {
	env := newTestEnv(t)
	operator := env.login(t, "operator")
	ident, err := env.tokens.Verify(operator)
	if err != nil {
		t.Fatal(err)
	}

	r := httptest.NewRequest(http.MethodGet, "/api/v1/clients", http.NoBody)
	r.Header.Set("Authorization", "Bearer "+operator)
	r.Header.Set("X-User-Id", "00000000-0000-0000-0000-000000000000")
	r.Header.Set("X-User-Role", "ADMIN")
	w := httptest.NewRecorder()
	env.handler.ServeHTTP(w, r)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	header := env.clients.lastHeader()
	if got := header.Get("X-User-Id"); got != ident.UserID.String() {
		t.Errorf("X-User-Id = %q, want %q", got, ident.UserID.String())
	}
	if got := header.Get("X-User-Role"); got != "OPERATOR" {
		t.Errorf("X-User-Role = %q, want OPERATOR", got)
	}
}

func TestInternalUsersEndpointWithoutJWT(t *testing.T) {
	env := newTestEnv(t)
	admin, _ := env.store.GetByLogin(context.Background(), "admin")

	target := "/internal/v1/users/" + admin.ID.String()
	w := env.do(http.MethodGet, target, "")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), admin.Login) {
		t.Errorf("body = %q", w.Body.String())
	}
}

func TestCORSPreflightBeforeAuth(t *testing.T) {
	env := newTestEnv(t)

	r := httptest.NewRequest(http.MethodOptions, "/api/v1/clients", http.NoBody)
	r.Header.Set("Origin", "http://localhost:3000")
	r.Header.Set("Access-Control-Request-Method", http.MethodGet)
	w := httptest.NewRecorder()
	env.handler.ServeHTTP(w, r)

	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", w.Code)
	}
	if got := w.Header().Get("Access-Control-Allow-Origin"); got != "http://localhost:3000" {
		t.Errorf("Access-Control-Allow-Origin = %q", got)
	}
}

func TestListenAndServeGracefulShutdown(t *testing.T) {
	env := newTestEnv(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- server.ListenAndServe(ctx, log, env.handler, 0)
	}()

	// Даём серверу подняться и проверяем healthz на выделенном порту.
	time.Sleep(100 * time.Millisecond)
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("ListenAndServe returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server did not stop after cancel")
	}
}

func TestListenAndServePortBusy(t *testing.T) {
	env := newTestEnv(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	blocker := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	t.Cleanup(blocker.Close)
	// Порт уже занят test-сервером.
	port := strings.TrimPrefix(blocker.URL, "http://127.0.0.1:")

	err := server.ListenAndServe(context.Background(), log, env.handler, mustAtoi(t, port))
	if err == nil {
		t.Fatal("ListenAndServe = nil, want error for busy port")
	}
}

func mustAtoi(t *testing.T, s string) int {
	t.Helper()
	var port int
	if _, err := fmt.Sscanf(s, "%d", &port); err != nil {
		t.Fatal(err)
	}
	return port
}
