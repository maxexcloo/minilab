package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/router"
	"modernc.org/sqlite"
)

const subredditLimit = 1000

type listStore struct {
	db *sql.DB
}

type savedList struct {
	Revision   int64    `json:"revision"`
	Subreddits []string `json:"subreddits"`
}

type listQuery interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func openLists(dataDirectory string) (*listStore, error) {
	path, err := filepath.Abs(dataDirectory)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(path, 0700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", sqliteURL(filepath.Join(path, "lists.sqlite"), "_txlock=immediate"))
	if err != nil {
		return nil, err
	}
	_, err = db.Exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, subreddits TEXT NOT NULL, revision INTEGER NOT NULL);
		CREATE TABLE IF NOT EXISTS deleted_lists (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
	`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &listStore{db: db}, nil
}

func sqliteURL(path, options string) string {
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "_busy_timeout=5000&" + options}
	return uri.String()
}

func snapshotLists(sourcePath, destinationPath string) error {
	source, err := filepath.Abs(sourcePath)
	if err != nil {
		return err
	}
	destination, err := filepath.Abs(destinationPath)
	if err != nil {
		return err
	}
	db, err := sql.Open("sqlite", sqliteURL(source, "mode=ro"))
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		return err
	}
	defer conn.Close()
	return conn.Raw(func(driverConn any) error {
		backup, err := driverConn.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		}).NewBackup(sqliteURL(destination, "mode=rwc"))
		if err != nil {
			return err
		}
		_, err = backup.Step(-1)
		return errors.Join(err, backup.Finish())
	})
}

func (s *listStore) close() {
	s.db.Close()
}

func (s *listStore) health() error {
	return s.db.Ping()
}

func listKey(name string) string {
	sum := sha256.Sum256([]byte(name))
	return hex.EncodeToString(sum[:])
}

func readList(ctx context.Context, query listQuery, key string) (savedList, error) {
	result := savedList{Subreddits: []string{}}
	var subreddits string
	err := query.QueryRowContext(ctx, `
		SELECT revision, subreddits FROM lists WHERE id = ?
		UNION ALL
		SELECT revision, '[]' FROM deleted_lists WHERE id = ?
		LIMIT 1
	`, key, key).Scan(&result.Revision, &subreddits)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return savedList{}, err
	}
	err = json.Unmarshal([]byte(subreddits), &result.Subreddits)
	return result, err
}

func writeList(ctx context.Context, tx *sql.Tx, key string, names []string, revision int64) error {
	if len(names) == 0 {
		if _, err := tx.ExecContext(ctx, "DELETE FROM lists WHERE id = ?", key); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO deleted_lists (id, revision) VALUES (?, ?)
			ON CONFLICT(id) DO UPDATE SET revision = excluded.revision
		`, key, revision+1)
		return err
	}
	encoded, err := json.Marshal(names)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO lists (id, subreddits, revision) VALUES (?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET subreddits = excluded.subreddits, revision = excluded.revision
	`, key, string(encoded), revision+1); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "DELETE FROM deleted_lists WHERE id = ?", key)
	return err
}

func (s *listStore) transaction(ctx context.Context, run func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := run(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *listStore) migrateLegacyLists(ctx context.Context, names []string) error {
	var legacy []string
	for _, name := range names {
		if name == strings.ToLower(name) {
			continue
		}
		old, err := readList(ctx, s.db, listKey(name))
		if err != nil {
			return err
		}
		if old.Revision != 0 {
			legacy = append(legacy, name)
		}
	}
	// Ordinary reads must work while another process holds the SQLite writer lock.
	if len(legacy) == 0 {
		return nil
	}
	return s.transaction(ctx, func(tx *sql.Tx) error {
		for _, name := range legacy {
			oldKey := listKey(name)
			old, err := readList(ctx, tx, oldKey)
			if err != nil {
				return err
			}
			if old.Revision == 0 {
				continue
			}
			key := listKey(strings.ToLower(name))
			current, err := readList(ctx, tx, key)
			if err != nil {
				return err
			}
			merged, err := normaliseSubreddits(strings.Join(append(current.Subreddits, old.Subreddits...), " "))
			if err != nil {
				return err
			}
			if err := writeList(ctx, tx, key, merged, max(current.Revision, old.Revision)); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "DELETE FROM lists WHERE id = ?", oldKey); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "DELETE FROM deleted_lists WHERE id = ?", oldKey); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *listStore) page(name string) (string, error) {
	if !listName.MatchString(name) {
		return "", nil
	}
	err := s.migrateLegacyLists(context.Background(), []string{name})
	if reservedList(name) {
		return "", err
	}
	return strings.ToLower(name), err
}

func (s *listStore) register(routes *router.Router[*core.RequestEvent]) {
	routes.Any("/api/normalise-lists", apis.WrapStdHandler(http.HandlerFunc(s.handleNormaliseLists)))
	routes.Any("/api/lists/{name}", apis.WrapStdHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handleList(w, r, false)
	})))
	routes.Any("/api/lists/{name}/transfer", apis.WrapStdHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handleList(w, r, true)
	})))
}

// Decode properties individually so valid JSON with a wrong shape retains the endpoint's validation error.
func listProperty[T any](input map[string]json.RawMessage, name string) T {
	var value T
	if err := json.Unmarshal(input[name], &value); err != nil {
		var zero T
		return zero
	}
	return value
}

func listStrings(input map[string]json.RawMessage, name string) []string {
	values := listProperty[[]*string](input, name)
	if values == nil {
		return nil
	}
	result := make([]string, len(values))
	for index, value := range values {
		if value == nil {
			return nil
		}
		result[index] = *value
	}
	return result
}

func groupedCount(count int) string {
	digits := strconv.Itoa(count)
	for position := len(digits) - 3; position > 0; position -= 3 {
		digits = digits[:position] + "," + digits[position:]
	}
	return digits
}

func listReplyError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func readListInput(w http.ResponseWriter, r *http.Request, limit int, tooLarge string) (map[string]json.RawMessage, bool) {
	var body json.RawMessage
	err := readJSON(w, r, limit, &body)
	if err != nil {
		writeJSONError(w, err, tooLarge)
		return nil, false
	}
	var input map[string]json.RawMessage
	_ = json.Unmarshal(body, &input)
	return input, true
}

func (s *listStore) handleNormaliseLists(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.EscapedPath() != "/api/normalise-lists" {
		listReplyError(w, http.StatusNotFound, "Unknown list path.")
		return
	}
	input, ok := readListInput(w, r, 150000, "Too many list names.")
	if !ok {
		return
	}
	names := listStrings(input, "names")
	if names == nil || len(names) > normaliseListBatchSize || slices.ContainsFunc(names, func(name string) bool {
		return !listName.MatchString(name)
	}) {
		listReplyError(w, http.StatusBadRequest, fmt.Sprintf("Provide up to %s valid list names.", groupedCount(normaliseListBatchSize)))
		return
	}
	ctx := r.Context()
	if err := s.migrateLegacyLists(ctx, names); err != nil {
		internalError(w, err)
		return
	}
	for i, name := range names {
		names[i] = strings.ToLower(name)
	}
	slices.Sort(names)
	names = slices.Compact(names)
	savedNames := make([]string, 0, len(names))
	for _, name := range names {
		saved, err := readList(ctx, s.db, listKey(name))
		if err != nil {
			internalError(w, err)
			return
		}
		if len(saved.Subreddits) > 0 {
			savedNames = append(savedNames, name)
		}
	}
	writeJSON(w, http.StatusOK, map[string][]string{"names": savedNames})
}

func (s *listStore) handleList(w http.ResponseWriter, r *http.Request, transfer bool) {
	originalName := r.PathValue("name")
	if !listName.MatchString(originalName) || strings.Contains(r.URL.EscapedPath(), "%") {
		listReplyError(w, http.StatusNotFound, "Unknown list path.")
		return
	}
	name := strings.ToLower(originalName)
	if reservedList(name) {
		listReplyError(w, http.StatusBadRequest, "This name is reserved. Choose another list name.")
		return
	}
	ctx := r.Context()
	if err := s.migrateLegacyLists(ctx, []string{originalName}); err != nil {
		internalError(w, err)
		return
	}
	key := listKey(name)
	stored, err := readList(ctx, s.db, key)
	if err != nil {
		internalError(w, err)
		return
	}
	if !transfer && r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, stored)
		return
	}
	method := http.MethodPut
	if transfer {
		method = http.MethodPost
	}
	if r.Method != method {
		listReplyError(w, http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	input, ok := readListInput(w, r, max(65536, len(stored.Subreddits)*24+1024), "List is too large.")
	if !ok {
		return
	}
	limit := max(subredditLimit, len(stored.Subreddits))
	revision := listProperty[*float64](input, "revision")
	values := listStrings(input, "subreddits")
	if revision == nil || *revision < 0 || *revision > 1<<53-1 || *revision != math.Trunc(*revision) || values == nil || len(values) > limit {
		listReplyError(w, http.StatusBadRequest, fmt.Sprintf("Provide a revision and up to %s subreddit names.", groupedCount(limit)))
		return
	}
	names, err := normaliseSubreddits(strings.Join(values, " "))
	if err != nil {
		listReplyError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(names) > limit {
		listReplyError(w, http.StatusBadRequest, fmt.Sprintf("Use up to %s subreddits.", groupedCount(limit)))
		return
	}

	var destination, action string
	if transfer {
		originalDestination := strings.Trim(listProperty[string](input, "destination"), jsWhitespace)
		destination = strings.ToLower(originalDestination)
		if !listName.MatchString(destination) || reservedList(destination) || destination == name {
			listReplyError(w, http.StatusBadRequest, "Choose a different valid destination list name.")
			return
		}
		action = listProperty[string](input, "action")
		if (action != "copy" && action != "move") || len(names) == 0 {
			listReplyError(w, http.StatusBadRequest, "Select subreddits to copy or move.")
			return
		}
		if err := s.migrateLegacyLists(ctx, []string{originalDestination}); err != nil {
			internalError(w, err)
			return
		}
	}

	var result savedList
	var message string
	status := http.StatusOK
	err = s.transaction(ctx, func(tx *sql.Tx) error {
		source, err := readList(ctx, tx, key)
		if err != nil {
			return err
		}
		if source.Revision != int64(*revision) {
			status = http.StatusConflict
			result = source
			message = "This list changed elsewhere. The latest list is loaded; try your change again."
			if transfer {
				message = "This list changed elsewhere. The latest list is loaded; select entries and try again."
			}
			return nil
		}
		if !transfer {
			if err := writeList(ctx, tx, key, names, source.Revision); err != nil {
				return err
			}
		} else {
			if slices.ContainsFunc(names, func(name string) bool { return !slices.Contains(source.Subreddits, name) }) {
				status = http.StatusBadRequest
				message = "Select entries that belong to this list."
				return nil
			}
			destinationKey := listKey(destination)
			target, err := readList(ctx, tx, destinationKey)
			if err != nil {
				return err
			}
			existingCount := len(target.Subreddits)
			combined := append(target.Subreddits, names...)
			slices.Sort(combined)
			combined = slices.Compact(combined)
			if len(combined) > subredditLimit {
				status = http.StatusBadRequest
				message = fmt.Sprintf("The destination would exceed %s subreddits.", groupedCount(subredditLimit))
				return nil
			}
			if len(combined) != existingCount {
				if err := writeList(ctx, tx, destinationKey, combined, target.Revision); err != nil {
					return err
				}
			}
			if action == "move" {
				remaining := slices.DeleteFunc(source.Subreddits, func(name string) bool {
					return slices.Contains(names, name)
				})
				if err := writeList(ctx, tx, key, remaining, source.Revision); err != nil {
					return err
				}
			}
		}
		result, err = readList(ctx, tx, key)
		return err
	})
	if err != nil {
		internalError(w, err)
		return
	}
	switch status {
	case http.StatusConflict:
		writeJSON(w, status, struct {
			savedList
			Error string `json:"error"`
		}{result, message})
	case http.StatusOK:
		writeJSON(w, status, result)
	default:
		listReplyError(w, status, message)
	}
}
