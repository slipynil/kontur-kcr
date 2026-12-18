// Package proxy перенаправляет публичные маршруты /api/v1 во внутренние сервисы
// как /internal/v1, проставляя проверенные заголовки пользователя (spec.md §1.1, §3.1;
// docs/api/internal/*.yaml).
package proxy

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/slipynil/kontur-kcr/services/identity/internal/auth"
	"github.com/slipynil/kontur-kcr/services/identity/internal/httpx"
)

// Имена внутренних сервисов.
const (
	ServiceClients         = "clients"
	ServiceImport          = "import"
	ServiceSnapshotArchive = "snapshot-archive"
	ServiceOperatorWork    = "operator-work"
	ServiceAssistant       = "assistant"
	ServiceClientHistory   = "client-history"
)

// Заголовки идентичности для внутренних сервисов; Gateway проставляет их сам
// и затирает присланные клиентом значения (docs/api/internal/*.yaml: X-User-Id, X-User-Role).
const (
	HeaderUserID   = "X-User-Id"
	HeaderUserRole = "X-User-Role"
)

const (
	publicPrefix   = "/api/v1"
	internalPrefix = "/internal/v1"
	// ADR-0022: model responses may exceed ordinary upstream and server timeouts.
	assistantTimeout = 5 * time.Minute
)

// Таймауты транспорта к внутренним сервисам.
const (
	dialTimeout           = 5 * time.Second
	keepAliveTimeout      = 30 * time.Second
	idleConnTimeout       = 90 * time.Second
	tlsHandshakeTimeout   = 5 * time.Second
	expectContinueTimeout = 1 * time.Second
	maxIdleConns          = 100
	maxIdleConnsPerHost   = 16
)

// Upstreams держит по одному reverse proxy на внутренний сервис.
type Upstreams struct {
	handlers map[string]http.Handler
}

// New создаёт прокси для всех внутренних сервисов; некорректный URL — ошибка запуска.
func New(
	log *slog.Logger,
	timeout time.Duration,
	clientsURL, importURL, operatorWorkURL, assistantURL, clientHistoryURL string,
) (*Upstreams, error) {
	services := map[string]string{
		ServiceClients:         clientsURL,
		ServiceImport:          importURL,
		ServiceSnapshotArchive: importURL,
		ServiceOperatorWork:    operatorWorkURL,
		ServiceAssistant:       assistantURL,
		ServiceClientHistory:   clientHistoryURL,
	}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: (&net.Dialer{
			Timeout:   dialTimeout,
			KeepAlive: keepAliveTimeout,
		}).DialContext,
		MaxIdleConns:          maxIdleConns,
		MaxIdleConnsPerHost:   maxIdleConnsPerHost,
		IdleConnTimeout:       idleConnTimeout,
		TLSHandshakeTimeout:   tlsHandshakeTimeout,
		ExpectContinueTimeout: expectContinueTimeout,
		ResponseHeaderTimeout: timeout,
	}

	handlers := make(map[string]http.Handler, len(services))
	for name, rawURL := range services {
		target, err := url.Parse(rawURL)
		if err != nil {
			return nil, fmt.Errorf("parse %s upstream url %q: %w", name, rawURL, err)
		}
		if target.Scheme == "" || target.Host == "" {
			return nil, fmt.Errorf("invalid %s upstream url %q: scheme and host are required", name, rawURL)
		}
		serviceTransport := transport
		if name == ServiceAssistant {
			serviceTransport = transport.Clone()
			serviceTransport.ResponseHeaderTimeout = assistantTimeout
		}
		handler := newReverseProxy(log, name, target, serviceTransport)
		if name == ServiceAssistant {
			handler = assistantHandler(handler)
		}
		handlers[name] = handler
	}
	return &Upstreams{handlers: handlers}, nil
}

// assistantHandler extends only assistant requests, including the server's write
// deadline. The context still bounds the complete response and follows cancellation.
func assistantHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), assistantTimeout)
		defer cancel()
		deadline, _ := ctx.Deadline()
		if err := http.NewResponseController(w).SetWriteDeadline(deadline); err != nil && !errors.Is(err, http.ErrNotSupported) {
			httpx.WriteError(w, http.StatusServiceUnavailable, "ASSISTANT_UNAVAILABLE", "Помощник временно недоступен, повторите позже")
			return
		}
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// Handler возвращает прокси-обработчик сервиса; неизвестное имя — ошибка сборки роутера.
func (u *Upstreams) Handler(service string) http.Handler {
	handler, ok := u.handlers[service]
	if !ok {
		panic(fmt.Sprintf("proxy: unknown upstream service %q", service))
	}
	return handler
}

// HandlerFunc возвращает прокси-обработчик как http.HandlerFunc для chi-роутера.
func (u *Upstreams) HandlerFunc(service string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u.Handler(service).ServeHTTP(w, r)
	}
}

func newReverseProxy(log *slog.Logger, name string, target *url.URL, transport http.RoundTripper) http.Handler {
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			if name == ServiceSnapshotArchive {
				// Архиву нужны только заголовки проверенной идентичности, не JWT и cookie.
				pr.Out.Header = make(http.Header)
				pr.Out.Header.Set("Accept-Encoding", "identity")
			} else {
				pr.SetXForwarded()
			}
			pr.Out.Host = target.Host
			pr.Out.URL.Scheme = target.Scheme
			pr.Out.URL.Host = target.Host
			pr.Out.URL.Path = rewritePath(pr.In.URL.Path)
			setIdentityHeaders(pr.Out, pr.In)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			// Технические детали наружу не отдаются, только в лог gateway.
			log.Error("upstream request failed",
				"upstream", name,
				"method", r.Method,
				"path", r.URL.Path,
				"error", err,
			)
			code := httpx.CodeServiceUnavailable
			if name == ServiceAssistant {
				code = "ASSISTANT_UNAVAILABLE"
			}
			if name == ServiceSnapshotArchive {
				w.Header().Set("Cache-Control", "no-store")
				code = "IMPORT_UNAVAILABLE"
			}
			httpx.WriteError(w, http.StatusServiceUnavailable, code,
				"Сервис временно недоступен, повторите позже")
		},
		Transport: transport,
	}
	if name == ServiceSnapshotArchive {
		rp.ModifyResponse = snapshotResponse
	}
	return rp
}

// Архив возвращает JSON либо сам XLSX, но не ссылку или редирект в хранилище.
func snapshotResponse(res *http.Response) error {
	if res.StatusCode != http.StatusOK && res.StatusCode < http.StatusBadRequest {
		return errors.New("unexpected archive status")
	}
	header := make(http.Header)
	header.Set("Cache-Control", "no-store")
	header.Set("X-Content-Type-Options", "nosniff")
	contentType, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode == http.StatusOK && strings.HasSuffix(res.Request.URL.Path, "/original.xlsx") {
		disposition := res.Header.Get("Content-Disposition")
		kind, _, parseErr := mime.ParseMediaType(disposition)
		if err != nil || contentType != "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
			parseErr != nil || kind != "attachment" {
			return errors.New("invalid archive attachment")
		}
		header.Set("Content-Disposition", disposition)
	} else if err != nil || contentType != "application/json" {
		return errors.New("invalid archive JSON response")
	}
	header.Set("Content-Type", contentType)
	if size := res.Header.Get("Content-Length"); size != "" {
		header.Set("Content-Length", size)
	}
	res.Header = header
	return nil
}

// rewritePath переводит публичный путь /api/v1/... во внутренний /internal/v1/...
func rewritePath(path string) string {
	if path == publicPrefix {
		return internalPrefix
	}
	if rest, ok := strings.CutPrefix(path, publicPrefix+"/"); ok {
		return internalPrefix + "/" + rest
	}
	return path
}

// setIdentityHeaders переносит проверенную идентичность в заголовки внутреннего запроса.
// Set перекрывает значения, присланные клиентом, — подделать X-User-Id снаружи нельзя.
func setIdentityHeaders(out, in *http.Request) {
	identity, ok := auth.FromContext(in.Context())
	if !ok {
		out.Header.Del(HeaderUserID)
		out.Header.Del(HeaderUserRole)
		return
	}
	out.Header.Set(HeaderUserID, identity.UserID.String())
	out.Header.Set(HeaderUserRole, string(identity.Role))
}
