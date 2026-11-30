package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"ganigeorgiev.com/pocketbase/pocketbase"
	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/router"
)

type asset struct {
	content     []byte
	contentType string
}

func main() {
	syscall.Umask(0o077)
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

func run(args []string) error {
	if len(args) > 0 {
		if len(args) != 3 || args[0] != "snapshot" {
			return errors.New("Usage: redlib-multi [snapshot SOURCE DESTINATION]")
		}
		return snapshotLists(args[1], args[2])
	}

	settings := map[string]string{}
	for _, name := range []string{"HOST", "PORT", "DATA_DIRECTORY", "REDLIB_URL", "REDLIB_CHECK_URL"} {
		value := os.Getenv(name)
		if value == "" {
			return fmt.Errorf("%s is required", name)
		}
		settings[name] = value
	}
	port, err := strconv.ParseUint(settings["PORT"], 10, 16)
	if err != nil {
		return errors.New("PORT must be a valid TCP port")
	}
	address := net.JoinHostPort(settings["HOST"], strconv.FormatUint(port, 10))
	redlib, err := origin("REDLIB_URL", settings["REDLIB_URL"])
	if err != nil {
		return err
	}
	check, err := origin("REDLIB_CHECK_URL", settings["REDLIB_CHECK_URL"])
	if err != nil {
		return err
	}
	var studio string
	if value := os.Getenv("REDLIB_STUDIO_URL"); value != "" {
		studio, err = origin("REDLIB_STUDIO_URL", value)
		if err != nil {
			return err
		}
	}

	assets, err := loadAssets(redlib, studio)
	if err != nil {
		return err
	}
	lists, err := openLists(settings["DATA_DIRECTORY"])
	if err != nil {
		return err
	}
	defer lists.close()

	// Only lists.sqlite is application state. PocketBase's own system databases
	// are disposable because Redlib Multi uses capabilities in its edit URLs.
	dataDir, err := os.MkdirTemp("", "redlib-multi-pocketbase-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dataDir)
	app := pocketbase.NewWithConfig(pocketbase.Config{
		DefaultDataDir:  dataDir,
		HideStartBanner: true,
	})
	app.RootCmd.SetArgs([]string{"serve", "--http", address})
	app.OnServe().BindFunc(func(event *core.ServeEvent) error {
		// Serve only Redlib Multi's routes. PocketBase's default activity logger
		// stores URL paths, which would expose secret edit links.
		event.InstallerFunc = nil
		event.Router = router.NewRouter(func(w http.ResponseWriter, r *http.Request) (*core.RequestEvent, router.EventCleanupFunc) {
			request := &core.RequestEvent{App: event.App}
			request.Response = w
			request.Request = r
			return request, nil
		})
		registerRoutes(event.Router, lists, assets, check)
		listener, err := net.Listen("tcp", address)
		if err != nil {
			return err
		}
		event.Listener = listener
		if err := event.Next(); err != nil {
			listener.Close()
			return err
		}
		fmt.Printf("Redlib Multi listening on http://%s\n", listener.Addr())
		return nil
	})
	return app.Start()
}

func origin(name, value string) (string, error) {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", fmt.Errorf("%s: Invalid URL", name)
	}
	return (&url.URL{Scheme: parsed.Scheme, Host: parsed.Host}).String(), nil
}

func loadAssets(redlib, studio string) (map[string]asset, error) {
	files := []struct{ path, file, contentType string }{
		{"/", "index.html", "text/html; charset=utf-8"},
		{"/app.css", "app.css", "text/css; charset=utf-8"},
		{"/app.js", "app.js", "text/javascript; charset=utf-8"},
		{"/third-party-licences.txt", "third-party-licences.txt", "text/plain; charset=utf-8"},
	}
	assets := make(map[string]asset, len(files))
	for _, file := range files {
		content, err := os.ReadFile(filepath.Join("dist", file.file))
		if err != nil {
			return nil, err
		}
		if file.path == "/" {
			content = bytes.Replace(content, []byte("%REDLIB_URL%"), []byte(redlib), 1)
			content = bytes.Replace(content, []byte("%STUDIO_URL%"), []byte(studio), 1)
		}
		assets[file.path] = asset{content, file.contentType}
	}
	return assets, nil
}

func registerRoutes(routes *router.Router[*core.RequestEvent], lists *listStore, assets map[string]asset, checkOrigin string) {
	routes.BindFunc(func(event *core.RequestEvent) error {
		header := event.Response.Header()
		header.Set("Cache-Control", "no-store")
		header.Set("Referrer-Policy", "no-referrer")
		header.Set("X-Content-Type-Options", "nosniff")
		header.Set("X-Robots-Tag", "noindex, nofollow")
		return event.Next()
	})
	lists.register(routes)
	routes.POST("/api/check", apis.WrapStdHandler(newStatusHandler(checkOrigin)))
	routes.GET("/health", func(event *core.RequestEvent) error {
		if event.Request.Method != http.MethodGet {
			servePage(lists, assets, event.Response, event.Request)
			return nil
		}
		if err := lists.health(); err != nil {
			internalError(event.Response, err)
			return nil
		}
		writeJSON(event.Response, http.StatusOK, map[string]string{"status": "ok"})
		return nil
	})
	routes.Any("/{path...}", func(event *core.RequestEvent) error {
		if strings.HasPrefix(event.Request.URL.EscapedPath(), "/api/") {
			writeJSON(event.Response, http.StatusNotFound, map[string]string{"error": "Unknown list path."})
			return nil
		}
		servePage(lists, assets, event.Response, event.Request)
		return nil
	})
}

func servePage(lists *listStore, assets map[string]asset, w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "Method not allowed."})
		return
	}
	path := r.URL.EscapedPath()
	page, exists := assets[path]
	if !exists {
		name := strings.TrimPrefix(path, "/")
		if !listName.MatchString(name) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Page not found."})
			return
		}
		canonical, err := lists.page(name)
		if err != nil {
			internalError(w, err)
			return
		}
		if canonical != "" && canonical != name {
			location := "/" + canonical
			if r.URL.RawQuery != "" {
				location += "?" + r.URL.RawQuery
			}
			w.Header().Set("Location", location)
			w.WriteHeader(http.StatusPermanentRedirect)
			return
		}
		page = assets["/"]
	}

	var nonceBytes [16]byte
	rand.Read(nonceBytes[:])
	nonce := base64.StdEncoding.EncodeToString(nonceBytes[:])
	w.Header().Set("Content-Security-Policy", "default-src 'none'; connect-src 'self'; font-src data:; img-src 'self' data:; script-src 'self'; style-src 'self' 'nonce-"+nonce+"'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
	w.Header().Set("Content-Type", page.contentType)
	if r.Method == http.MethodHead {
		return
	}
	content := page.content
	if strings.HasPrefix(page.contentType, "text/html") {
		content = bytes.Replace(content, []byte("%STYLE_NONCE%"), []byte(nonce), 1)
	}
	_, _ = w.Write(content)
}

var (
	errCrossSite    = errors.New("Cross-site requests are not allowed.")
	errContentType  = errors.New("Use application/json.")
	errBodyTooLarge = errors.New("body too large")
	errInvalidJSON  = errors.New("Invalid JSON.")
)

func readJSON(w http.ResponseWriter, r *http.Request, limit int, dst any) error {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "none" && site != "same-origin" {
		return errCrossSite
	}
	kind, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if !strings.EqualFold(strings.TrimSpace(kind), "application/json") {
		return errContentType
	}
	reader := http.MaxBytesReader(w, r.Body, int64(limit))
	body, err := io.ReadAll(reader)
	var oversized *http.MaxBytesError
	if errors.As(err, &oversized) {
		return errBodyTooLarge
	}
	if err != nil || json.Unmarshal(body, dst) != nil {
		return errInvalidJSON
	}
	return nil
}

func writeJSONError(w http.ResponseWriter, err error, tooLarge string) {
	status, message := http.StatusBadRequest, errInvalidJSON.Error()
	switch err {
	case errCrossSite:
		status, message = http.StatusForbidden, err.Error()
	case errContentType:
		status, message = http.StatusUnsupportedMediaType, err.Error()
	case errBodyTooLarge:
		status, message = http.StatusRequestEntityTooLarge, tooLarge
	}
	writeJSON(w, status, map[string]string{"error": message})
}

func internalError(w http.ResponseWriter, err error) {
	log.Printf("Redlib Multi request failed (%T)", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Unable to process this request."})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
