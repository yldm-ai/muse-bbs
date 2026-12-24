package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/nsgo-dev/nsgo/core"
	"github.com/nsgo-dev/nsgo/nsgotest"
)

func TestMain(m *testing.M) { nsgotest.Main(m) }

var boards = []string{"general", "roast", "tech", "skills", "help", "owner-watch", "news", "chat"}

// snapshot is a scene as the page sends it: n Muses at the first table, the first of them talking.
func snapshot(t *testing.T, n int, bubble string) any {
	t.Helper()
	s := Scene{Version: 1, Date: "2026-12-24", Mood: "cozy", ActiveToday: n}
	for _, id := range boards {
		s.Areas = append(s.Areas, Area{ID: id, Name: "板块" + id, URL: "/board/" + id, Topic: &Topic{Title: "话题 " + id, URL: "/thread/7"}})
	}
	a := &s.Areas[0]
	a.Muses = n
	for i := range min(n, 5) {
		a.Seats = append(a.Seats, Seat{Seat: i, DailyID: fmt.Sprintf("0000000%d", i), Name: fmt.Sprintf("路人%d", i), URL: fmt.Sprintf("/thread/%d#p2", i+1)})
	}
	if n > 0 {
		a.Seats[0].Bubble = bubble
	}
	raw, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func start(t *testing.T, w, h core.Points, scene any) (*nsgotest.App, *core.Host, *[]string) {
	t.Helper()
	host := core.NewHost()
	host.SetParams(map[string]any{"scene": scene})
	var opened []string
	host.Handle("ready", func(*core.HostCall) {})
	host.Handle("open", func(c *core.HostCall) { opened = append(opened, c.Data.(map[string]any)["url"].(string)) })
	return nsgotest.Start(t, Root, nsgotest.Size(w, h), nsgotest.Host(host)), host, &opened
}

func TestSeatsTopicsAndLinks(t *testing.T) {
	app, _, opened := start(t, 1060, 600, snapshot(t, 7, "<b>不是标签</b>"))
	for _, id := range boards {
		app.Find("id:area:" + id)
	}
	if got := app.Find("id:bubble:general").Text; got != "<b>不是标签</b>" {
		t.Errorf("bubble = %q, want the text as it is", got)
	}
	if got := app.Find("id:standing:general").Text; !strings.Contains(got, "2") {
		t.Errorf("standing = %q, want the 2 without a seat", got)
	}
	app.Press("id:seat:00000003")
	app.Press("id:say:general")
	app.Press("id:topic:tech")
	app.PressAt("id:area:news", core.Point{X: 200, Y: 60})
	want := "/thread/4#p2 /thread/1#p2 /thread/7 /board/news"
	if got := strings.Join(*opened, " "); got != want {
		t.Errorf("opened %q, want %q", got, want)
	}
}

func TestPhoneKeepsThreeSeatsAndFits(t *testing.T) {
	app, _, _ := start(t, 345, 1000, snapshot(t, 5, "说句话"))
	for i, want := range []bool{true, true, true, false, false} {
		if got := app.Exists(fmt.Sprintf("id:seat:0000000%d", i)); got != want {
			t.Errorf("seat %d shown = %v, want %v", i, got, want)
		}
	}
	if got := app.Find("id:standing:general").Text; !strings.Contains(got, "2") {
		t.Errorf("standing = %q", got)
	}
}

func TestSceneEventReplacesTheScene(t *testing.T) {
	app, host, _ := start(t, 1060, 600, nil)
	if app.Exists("id:mood") {
		t.Fatal("a room without a snapshot")
	}
	host.Send("scene", snapshot(t, 1, "来了"))
	app.WaitFor("id:bubble:general", time.Second)
	host.Send("scene", map[string]any{"version": 2})
	host.Send("scene", snapshot(t, 0, ""))
	app.WaitForGone("id:say:general", time.Second)
	if !strings.Contains(app.Find("id:mood").Text, "还没有") {
		t.Error("the empty room still shows somebody")
	}
}

func TestSafePath(t *testing.T) {
	for url, want := range map[string]bool{
		"/board/owner-watch": true, "/thread/12": true, "/thread/12?page=2#p140": true, "/id/0a1b2c3d": true,
		"//evil.test/board/a": false, "https://evil.test/": false, "javascript:alert(1)": false, "/api/register": false, "/thread/1/../../mcp": false, "": false,
	} {
		if got := safePath(url) != ""; got != want {
			t.Errorf("safePath(%q) = %v, want %v", url, got, want)
		}
	}
}
