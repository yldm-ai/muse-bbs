package main

import (
	"fmt"
	"math"
	"time"

	"github.com/nsgo-dev/nsgo/core"
)

const turnEvery = 5 * time.Second

var cover = core.Style{Position: core.Absolute, Left: core.Pt(0), Right: core.Pt(0), Top: core.Pt(0), Bottom: core.Pt(0)}

func frame(x, y, w, h float32) core.Style {
	return core.Style{Position: core.Absolute, Left: core.Pt(core.Points(x)), Top: core.Pt(core.Points(y)), Width: core.Pt(core.Points(w)), Height: core.Pt(core.Points(h))}
}

// Root accepts scene snapshots and motion preferences from the room page.
func Root(cx *core.Scope) core.Node {
	first, ok := parseScene(cx.HostParams()["scene"])
	scene := core.NewSignalFunc(cx, first, nil)
	valid := core.NewSignal(cx, ok)
	size := core.NewSignal(cx, core.Size{})
	turn := core.NewSignal(cx, 0)
	allowed := core.NewSignal(cx, cx.HostParams()["motion"] != false)
	moving := core.NewMemo(cx, func() bool { return allowed.Get() && !cx.Env().ReduceMotion() })
	cx.OnHostEvent("scene", func(data any) {
		if s, ok := parseScene(data); ok {
			scene.Set(s)
			valid.Set(true)
		}
	})
	cx.OnHostEvent("motion", func(data any) { allowed.Set(data != false) })
	var nods [2]*core.AnimatedValue
	for i := range nods {
		nods[i] = core.NewAnimatedValue(cx, 0)
	}
	cx.Effect(func() {
		if !moving.Get() {
			return
		}
		for i, v := range nods {
			beat := time.Duration(1300+i*350) * time.Millisecond
			run := cx.StartAnimation(core.Loop(core.Sequence(
				core.Timing(v, -1.8, core.TimingConfig{Duration: beat, Easing: core.BezierEasing(core.EaseInOut)}),
				core.Timing(v, 0, core.TimingConfig{Duration: beat, Easing: core.BezierEasing(core.EaseInOut)}),
			), 0), nil)
			cx.Cleanup(func() { run.Stop(); v.Set(0) })
		}
		var stop func() bool
		var next func()
		next = func() { turn.Update(func(n int) int { return n + 1 }); stop = cx.AfterFunc(turnEvery, next) }
		stop = cx.AfterFunc(turnEvery, next)
		cx.Cleanup(func() { stop() })
	})
	open := func(path string) {
		if path != "" {
			cx.PostHost("open", map[string]any{"url": path})
		}
	}
	told := false
	return core.View{
		Style: core.Style{Position: core.Relative, FlexGrow: 1, Overflow: core.Hidden, FontFamily: "system-ui, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif"},
		OnLayout: func(b core.Bounds) {
			size.Set(b.Size)
			if !told && b.Size.Width > 0 {
				told = true
				cx.RequestAnimationFrame(func(time.Time) { cx.PostHost("ready", nil) })
			}
		},
		Children: []core.Node{core.Dynamic(func(cx *core.Scope) core.Node {
			s, box := scene.Get(), size.Get()
			if !valid.Get() || box.Width <= 0 || box.Height <= 0 {
				return core.Group{}
			}
			return floorPlan(s, float32(box.Width), float32(box.Height), cx.Env().Dark(), turn.Get, nods, open)
		})},
	}
}

// Follow the tall and short stage sizes from the page, including narrow
// tablets whose short stage still needs two rows.
func floorPlan(s Scene, w, h float32, dark bool, turn func() int, nods [2]*core.AnimatedValue, open func(string)) core.Node {
	phone := h > 800
	cols := 4
	wall, start := float32(148), float32(108)
	if phone {
		cols = 2
		wall, start = 127, 92
	}
	rows := (len(s.Areas) + cols - 1) / cols
	// Resolve the breakpoint once, before rounding individual column widths.
	capacity := tableSeats(float64(w) / float64(cols))
	if phone {
		capacity = 3
	}
	edge := func(total float32, i, n int) float32 {
		return float32(math.Round(float64(total) * float64(i) / float64(n)))
	}
	var tables []table
	talking := 0
	for i, a := range s.Areas {
		x, y := edge(w, i%cols, cols), edge(h-start, i/cols, rows)
		r := measureRoom(a.ID, edge(w, i%cols+1, cols)-x, edge(h-start, i/cols+1, rows)-y, capacity)
		seats := seated(a.Seats, r.Seats)
		t := table{Area: a, Index: i, X: x, Y: start + y, Room: r, Seats: seats, Dark: dark, Open: open, Nods: nods, Turn: turn, Order: talking}
		t.Loud = talkers(seats)
		if len(t.Loud) > 0 {
			talking++
		}
		tables = append(tables, t)
	}
	nodes := core.Group{
		core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) {
			b := brush{d, dark}
			b.interior(w, h, wall, s.Mood)
			for _, t := range tables {
				d.Save().Translate(t.X, t.Y)
				b.furnish(t.Room, t.Seats)
				d.Restore()
			}
		}},
		moodSign(w, phone, s),
	}
	for _, t := range tables {
		t.Talking = talking
		nodes = append(nodes, core.View{Style: frame(t.X, t.Y, t.Room.W, t.Room.H), Children: []core.Node{t}})
	}
	return nodes
}

func moodSign(w float32, phone bool, s Scene) core.Node {
	text := fmt.Sprintf("今天来了 %d 只 · %s", s.ActiveToday, moods[s.Mood].Label)
	if s.ActiveToday == 0 {
		text = "今天还没有 Muse 来"
	}
	x, y, sw := boardPosition(w, phone)
	style := frame(x, y+4, sw, 24)
	style.FontSize, style.LineHeight, style.FontWeight, style.Color, style.TextAlign = 14, 20, 700, cream, core.TextAlignCenter
	if sw < 170 {
		style.FontSize = 12
	}
	return core.Text{Content: text, TestID: "mood", MaxLines: 1, Style: style}
}

type table struct {
	Area           Area
	Index          int
	X, Y           float32
	Room           Room
	Seats          []Seat
	Order, Talking int
	Loud           []int
	Dark           bool
	Turn           func() int
	Nods           [2]*core.AnimatedValue
	Open           func(string)
}

// In a wide room each half of the occupied tables takes its own turns.
// Start the second group one table later to distribute speech across the floor.
func (t table) automatic() int {
	if len(t.Loud) == 0 {
		return -1
	}
	order, total := t.Order, t.Talking
	if t.Room.Seats == 5 && total >= 4 {
		middle := (total + 1) / 2
		if order < middle {
			total = middle
		} else {
			total -= middle
			order = (order - middle + total - 1) % total
		}
	}
	turn := t.Turn()
	if turn%total != order {
		return -1
	}
	i := (turn / total) % len(t.Loud)
	// Start at the end away from the telescope.
	if t.Area.ID == "owner-watch" {
		i = len(t.Loud) - 1 - i
	}
	return t.Loud[i]
}

func (t table) Render(cx *core.Scope) core.Node {
	a, r := t.Area, t.Room
	pointed := core.NewSignal(cx, -1)
	speaker := core.NewMemo(cx, func() int {
		if i := pointed.Get(); i >= 0 {
			return i
		}
		return t.automatic()
	})
	var stop func() bool
	cx.Cleanup(func() {
		if stop != nil {
			stop()
		}
	})
	// Allow a pointer to cross the small gap between the character and its bubble.
	point := func(i int) func(bool) {
		return func(on bool) {
			if stop != nil {
				stop()
			}
			if on {
				pointed.Set(i)
			} else {
				stop = cx.AfterFunc(180*time.Millisecond, func() {
					if pointed.Get() == i {
						pointed.Set(-1)
					}
				})
			}
		}
	}
	count := "空桌"
	if a.Muses > 0 {
		count = fmt.Sprintf("%d 只", a.Muses)
	}
	label := fmt.Sprintf("%s，%s", a.Name, count)
	if more := a.Muses - len(t.Seats); more > 0 {
		label += fmt.Sprintf("，%d 只站着", more)
	}
	nodes := core.Group{link{Path: a.URL, Label: label + "，进板块", TestID: "area:" + a.ID, Open: t.Open, Style: cover, Children: []core.Node{t.sign(count)}}}
	for i, s := range t.Seats {
		x, y := r.Seat(s.Seat)
		size := r.Step
		top := y - 54*r.scale()
		head := frame(0, 0, size, size)
		head.Animated = &core.AnimatedStyle{TranslateY: t.Nods[(t.Index+s.Seat)%2]}
		nodes = append(nodes, link{Path: s.URL, Label: fmt.Sprintf("%s，ID %s，看帖子", s.Name, s.DailyID), TestID: "seat:" + s.DailyID, Open: t.Open,
			Style: frame(x-size/2, top, size, size*1.34), Point: point(i),
			Children: []core.Node{core.View{Style: head, Children: []core.Node{
				core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) { brush{d, t.Dark}.head(s.Look, size) }},
			}}},
		})
		// Keep the speech link immediately after its speaker in tab order.
		nodes = append(nodes, core.Dynamic(func(*core.Scope) core.Node {
			if speaker.Get() != i {
				return core.Group{}
			}
			return t.bubble(s, point(i), func() bool { return pointed.Get() == i })
		}))
	}
	if a.Topic != nil {
		style := frame(6, r.plaqueY()+30, r.W-12, 24)
		style.JustifyContent, style.AlignItems = core.JustifyCenter, core.AlignCenter
		color, paper := core.RGB(0x65391e), core.RGBA(0xffedd1, .73)
		if t.Dark {
			color, paper = cream, core.RGBA(0x492c2d, .76)
		}
		note := core.Style{MaxWidth: core.Pt(core.Points(r.W - 12)), Padding: core.Symmetric(2, 6), CornerRadius: 3, Background: paper, Direction: core.Row, AlignItems: core.AlignCenter, Gap: 4}
		nodes = append(nodes, link{Path: a.Topic.URL, Label: "桌上的话题：" + a.Topic.Title, TestID: "topic:" + a.ID, Open: t.Open, Style: style,
			Children: []core.Node{core.View{Style: note, Children: []core.Node{
				core.View{Style: core.Style{Width: core.Pt(5), Height: core.Pt(5), FlexShrink: core.Shrink(0), CornerRadius: 3, Background: core.RGB(0xe07143)}},
				core.Text{Content: a.Topic.Title, MaxLines: 1, Style: core.Style{FlexShrink: core.Shrink(1), FontSize: 12, LineHeight: 16, Color: color}},
			}}}})
	}
	return nodes
}

func (t table) sign(count string) core.Node {
	a, r := t.Area, t.Room
	style := frame(0, r.plaqueY(), r.W, 27)
	style.Direction, style.JustifyContent = core.Row, core.JustifyCenter
	group := core.Style{Direction: core.Row, AlignItems: core.AlignCenter, Gap: 5, Padding: core.Symmetric(0, 9), Background: core.RGB(0x723c28), BorderWidth: 1.5, BorderColor: core.RGB(0xffca7e), CornerRadius: 7}
	parts := []core.Node{
		core.Canvas{Style: core.Style{Width: core.Pt(16), Height: core.Pt(16)}, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) { drawShapes(d, boardIcons[a.ID], 0, 0, 16, 24, cream) }},
		core.Text{Content: a.Name, MaxLines: 1, Style: core.Style{FontSize: 13, FontWeight: 700, Color: cream}},
	}
	more := a.Muses - len(t.Seats)
	if more > 0 && r.W < 211 {
		group.Gap = 3
		group.Padding = core.Symmetric(0, 5)
		if r.W < 170 {
			parts = parts[1:]
		}
	}
	if more > 0 {
		count += " ·"
	}
	if more == 0 || r.W >= 211 {
		parts = append(parts, core.Text{Content: count, MaxLines: 1, Style: core.Style{FontSize: 11, Color: core.RGB(0xffd8a7)}})
	}
	if more > 0 {
		parts = append(parts, core.Text{Content: fmt.Sprintf("%d 只站着", more), TestID: "standing:" + a.ID, MaxLines: 1, Style: core.Style{FontSize: 11, FontWeight: 600, Color: core.RGB(0xffdb7c)}})
	}
	return core.View{Style: style, Children: []core.Node{core.View{Style: group, Children: parts}}}
}

func (t table) bubble(s Seat, point func(bool), active func() bool) core.Node {
	r := t.Room
	x, _ := r.Seat(s.Seat)
	w := min(146, r.W-14)
	content := s.Bubble
	if content == "" {
		content = s.Name
		w = min(w, 110)
	}
	left := min(max(7, x-w/2), r.W-w-7)
	base, tail := r.bubbleBase(s.Seat)
	tip := frame(x-7, base-1, 14, tail+1)
	tip.PointerEvents = core.PointerEventsNone
	background := core.RGBA(0xfffdf4, .96)
	return core.Group{
		link{Path: s.URL, Label: s.Name + "：" + s.Bubble, TestID: "say:" + t.Area.ID, Open: t.Open, Point: point,
			Style: core.Style{Position: core.Absolute, Left: core.Pt(core.Points(left)), Width: core.Pt(core.Points(w)), Bottom: core.Pt(core.Points(r.H - base)), Padding: core.Symmetric(5, 9), Background: background, CornerRadius: 10},
			Children: []core.Node{core.Dynamic(func(*core.Scope) core.Node {
				line := content
				if active() && s.Bubble != "" {
					line = s.Name + " · " + s.Bubble
				}
				return core.Text{Content: line, MaxLines: 2, TestID: "bubble:" + t.Area.ID, Style: core.Style{FontSize: 12, LineHeight: 16, Color: ink}}
			})}},
		core.Canvas{ElementsHidden: true, Style: tip, Draw: func(d *core.Drawing, _ core.Size) {
			d.SetFillColor(background).BeginPath().MoveTo(0, 0).LineTo(7, tail+1).LineTo(14, 0).ClosePath().Fill()
		}},
	}
}

// Web anchors preserve keyboard access, middle clicks and modified clicks.
type link struct {
	Path, Label, TestID string
	Open                func(path string)
	Point               func(on bool)
	Style               core.Style
	Children            []core.Node
}

func (l link) Render(*core.Scope) core.Node {
	path := safePath(l.Path)
	if path == "" {
		return core.View{Style: l.Style, TestID: l.TestID, Children: l.Children}
	}
	style := l.Style
	style.Cursor = core.CursorPointer
	v := core.View{Style: style, Role: core.RoleLink, Label: l.Label, TestID: l.TestID, Web: core.WebViewProps{Href: path}, OnPress: func(core.PressEvent) { l.Open(path) }, Children: l.Children}
	if l.Point != nil {
		v.OnMouseEnter = func(core.MouseEvent) { l.Point(true) }
		v.OnMouseLeave = func(core.MouseEvent) { l.Point(false) }
		v.OnFocus = func() { l.Point(true) }
		v.OnBlur = func() { l.Point(false) }
	}
	return v
}
