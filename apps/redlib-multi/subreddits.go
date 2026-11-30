package main

import (
	"container/list"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

const normaliseListBatchSize = 1000

// Match the browser's ECMAScript whitespace when interpreting pasted lists.
const jsWhitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

var (
	listName        = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	subredditName   = regexp.MustCompile(`^[a-z0-9_]{2,21}$`)
	subredditURL    = regexp.MustCompile(`https?://[^` + jsWhitespace + `/]+/(?:r/)?`)
	subredditTokens = regexp.MustCompile(`[` + jsWhitespace + `,+]+`)
	statusSpaces    = regexp.MustCompile(`[` + jsWhitespace + `]+`)
	errorHeading    = statusMarker("div", "error", true)
	wallHeading     = statusMarker("div", "wall", true)
	subredditLabel  = statusMarker("p", "sub_name", false)
)

func reservedList(name string) bool {
	return strings.EqualFold(name, "health")
}

func normaliseSubreddits(input string) ([]string, error) {
	value := cases.Lower(language.Und).String(strings.Trim(input, jsWhitespace))
	tokens := subredditTokens.Split(subredditURL.ReplaceAllString(value, ""), -1)
	names := make([]string, 0, len(tokens))
	for _, token := range tokens {
		if token == "" {
			continue
		}
		if strings.HasPrefix(token, "/r/") {
			token = strings.TrimPrefix(token, "/r/")
		} else {
			token = strings.TrimPrefix(token, "r/")
		}
		token = strings.TrimSuffix(token, "/")
		if !subredditName.MatchString(token) {
			return nil, fmt.Errorf("Invalid subreddit: %s. Use 2–21 letters, numbers or underscores.", token)
		}
		names = append(names, token)
	}
	sort.Strings(names)
	return slices.Compact(names), nil
}

func statusMarker(tag, id string, heading bool) *regexp.Regexp {
	const attributes = `(?:[^<>"']|"[^"]*"|'[^']*')*`
	space := "[" + jsWhitespace + "]"
	pattern := `(?i)<` + tag + space + `+(?:` + attributes + space + `)?id` + space + `*=` + space +
		`*(?:"` + id + `"|'` + id + `'|` + id + `)(?:` + space + `+` + attributes + `)?>`
	if heading {
		pattern += space + `*<h1(?:` + space + attributes + `)?>`
		tag = "h1"
	}
	return regexp.MustCompile(pattern + `([^<]*)</` + tag + space + `*>`)
}

func subredditStatus(html, name string) string {
	read := func(marker *regexp.Regexp) (string, bool) {
		match := marker.FindStringSubmatch(html)
		if match == nil {
			return "", false
		}
		return strings.ToLower(statusSpaces.ReplaceAllString(strings.Trim(match[1], jsWhitespace), " ")), true
	}
	label := "r/" + name
	if heading, found := read(errorHeading); found {
		switch heading {
		case label + " has been banned from reddit":
			return "banned"
		case label + " is a private community":
			return "private"
		default:
			return "unknown"
		}
	}
	if heading, _ := read(wallHeading); heading == label+" is quarantined" || heading == label+" is gated" {
		return "restricted"
	}
	if value, _ := read(subredditLabel); value == label {
		return "available"
	}
	return "unknown"
}

type cachedStatus struct {
	name, value string
	expires     time.Time
}

func newStatusHandler(checkOrigin string) http.HandlerFunc {
	var mutex sync.Mutex
	entries := make(map[string]*list.Element)
	order := list.New()
	client := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return func(w http.ResponseWriter, r *http.Request) {
		var raw json.RawMessage
		if err := readJSON(w, r, 1024, &raw); err != nil {
			writeJSONError(w, err, "Check one subreddit at a time.")
			return
		}
		var payload map[string]any
		_ = json.Unmarshal(raw, &payload)
		name, _ := payload["subreddit"].(string)
		if !subredditName.MatchString(name) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Provide a valid subreddit name."})
			return
		}

		mutex.Lock()
		if element := entries[name]; element != nil {
			entry := element.Value.(cachedStatus)
			if time.Now().Before(entry.expires) {
				mutex.Unlock()
				writeJSON(w, http.StatusOK, map[string]string{"status": entry.value})
				return
			}
		}
		mutex.Unlock()

		value := "unknown"
		request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, checkOrigin+"/r/"+name+"?limit=1", nil)
		if err == nil {
			request.Header.Set("User-Agent", "Redlib-Multi")
			response, err := client.Do(request)
			if err == nil {
				switch response.StatusCode {
				case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
					http.StatusTemporaryRedirect, http.StatusPermanentRedirect, http.StatusTooManyRequests:
				default:
					if response.StatusCode < http.StatusInternalServerError {
						if body, err := io.ReadAll(response.Body); err == nil {
							value = subredditStatus(string(body), name)
						}
					}
				}
				response.Body.Close()
			}
		}
		ttl := 15 * time.Minute
		if value == "unknown" {
			ttl = time.Minute
		}

		mutex.Lock()
		if order.Len() >= 1000 {
			oldest := order.Front()
			delete(entries, oldest.Value.(cachedStatus).name)
			order.Remove(oldest)
		}
		entry := cachedStatus{name: name, value: value, expires: time.Now().Add(ttl)}
		if element := entries[name]; element != nil {
			element.Value = entry
		} else {
			entries[name] = order.PushBack(entry)
		}
		mutex.Unlock()

		writeJSON(w, http.StatusOK, map[string]string{"status": value})
	}
}
