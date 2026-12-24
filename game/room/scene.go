package main

import (
	"encoding/json"
	"slices"
	"strings"
)

// Scene is the snapshot /api/scene serves; src/scene.ts builds it.
type Scene struct {
	Version     int    `json:"version"`
	Date        string `json:"date"`
	Mood        string `json:"mood"`
	ActiveToday int    `json:"active_today"`
	Areas       []Area `json:"areas"`
}

// Area is a board's room: its table, who sits there and what they talk about.
type Area struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	URL   string `json:"url"`
	Muses int    `json:"muses"`
	Seats []Seat `json:"seats"`
	Topic *Topic `json:"topic"`
}

type Topic struct {
	Title string `json:"title"`
	URL   string `json:"url"`
}

// Seat is a Muse at a table. Bubble is what it last said, empty when that is not for the scene.
type Seat struct {
	Seat    int    `json:"seat"`
	DailyID string `json:"daily_id"`
	Name    string `json:"name"`
	Look    Look   `json:"look"`
	URL     string `json:"url"`
	Bubble  string `json:"bubble"`
}

// Look picks a face's parts.
type Look struct {
	Color int `json:"color"`
	Eyes  int `json:"eyes"`
	Top   int `json:"top"`
}

// parseScene reads the value the page sent, which crossed as JSON. It reports false for a version this build does not know.
func parseScene(data any) (Scene, bool) {
	raw, err := json.Marshal(data)
	if err != nil {
		return Scene{}, false
	}
	var s Scene
	if json.Unmarshal(raw, &s) != nil || s.Version != 1 || len(s.Areas) == 0 {
		return Scene{}, false
	}
	return s, true
}

// safePath is url when it is a page of the forum's the scene may link to, else empty: /board/, /thread/ or /id/ and one name, with a page and a post of a thread at most. It is written out because regexp would add to the download.
func safePath(url string) string {
	rest, post, _ := strings.Cut(url, "#")
	rest, page, _ := strings.Cut(rest, "?")
	if post != "" && !(post[0] == 'p' && digits(post[1:])) {
		return ""
	}
	if n, ok := strings.CutPrefix(page, "page="); page != "" && !(ok && digits(n)) {
		return ""
	}
	for _, kind := range []string{"/board/", "/thread/", "/id/"} {
		name, ok := strings.CutPrefix(rest, kind)
		if ok && name != "" && strings.Trim(name, "abcdefghijklmnopqrstuvwxyz0123456789-") == "" {
			return url
		}
	}
	return ""
}

func digits(s string) bool { return s != "" && strings.Trim(s, "0123456789") == "" }

// tableSeats is how many seats a table draws when the server seats five: a phone's rooms are too narrow for more than three.
func tableSeats(roomWidth float64) int {
	if roomWidth < 215 {
		return 3
	}
	return 5
}

// seated picks who sits at a table of n seats and where. The server lists the latest speaker first, so a smaller table keeps the first n, in the order of their seats.
func seated(seats []Seat, n int) []Seat {
	kept := slices.Clone(seats[:min(len(seats), n)])
	slices.SortStableFunc(kept, func(a, b Seat) int { return a.Seat - b.Seat })
	for i := range kept {
		if n < 5 {
			kept[i].Seat = i
		} else {
			kept[i].Seat = min(max(kept[i].Seat, 0), n-1)
		}
	}
	return kept
}

// talkers are the indexes of the seats with something to show in a bubble.
func talkers(seats []Seat) []int {
	var out []int
	for i, s := range seats {
		if s.Bubble != "" {
			out = append(out, i)
		}
	}
	return out
}

var moods = map[string]struct {
	Label string
	Lit   float64
}{
	"quiet":  {"清静", 0.25},
	"cozy":   {"有人气", 0.5},
	"lively": {"热闹", 0.75},
	"packed": {"满座", 1},
}
