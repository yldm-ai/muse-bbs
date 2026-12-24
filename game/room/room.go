package main

import (
	"fmt"
	"math"
	"time"

	"github.com/nsgo-dev/nsgo/core"
)

const (
	roofHeight = 72
	// turnEvery moves one table's bubble on; with eight tables each keeps its bubble for eight turns.
	turnEvery = 1500 * time.Millisecond
)

// Root is the tea room: eight boards' rooms in a house cut open, seen from the front. The page gives the snapshot as the "scene" launch parameter, sends newer ones as "scene" events and turns motion off and on with "motion". The app posts "ready" once it is drawn, and "open" with the path of what is pressed.
func Root(cx *core.Scope) core.Node {
	first, ok := parseScene(cx.HostParams()["scene"])
	scene := core.NewSignalFunc(cx, first, nil)
	valid := core.NewSignal(cx, ok)
	size := core.NewSignal(cx, core.Size{})
	turn := core.NewSignal(cx, 0)
	allowed := core.NewSignal(cx, cx.HostParams()["motion"] != false)
	moving := core.NewMemo(cx, func() bool { return allowed.Get() && !cx.Env().ReduceMotion() })
	palette := func() Palette {
		if cx.Env().Dark() {
			return night
		}
		return day
	}

	cx.OnHostEvent("scene", func(data any) {
		if s, ok := parseScene(data); ok {
			scene.Set(s)
			valid.Set(true)
		}
	})
	cx.OnHostEvent("motion", func(data any) { allowed.Set(data != false) })

	// Two waves a beat apart, so that neighbours do not nod together.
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
				core.Timing(v, -3, core.TimingConfig{Duration: beat, Easing: core.BezierEasing(core.EaseInOut)}),
				core.Timing(v, 0, core.TimingConfig{Duration: beat, Easing: core.BezierEasing(core.EaseInOut)}),
			), 0), nil)
			cx.Cleanup(func() {
				run.Stop()
				v.Set(0)
			})
		}
		var stop func() bool
		var next func()
		next = func() {
			turn.Update(func(n int) int { return n + 1 })
			stop = cx.AfterFunc(turnEvery, next)
		}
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
		StyleFunc: func() core.Style { return core.Style{Background: palette().Shelf} },
		Style:     core.Style{Position: core.Relative, FlexGrow: 1, Overflow: core.Hidden, FontFamily: "system-ui, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif"},
		OnLayout: func(b core.Bounds) {
			size.Set(b.Size)
			if !told && b.Size.Width > 0 {
				told = true
				cx.RequestAnimationFrame(func(time.Time) { cx.PostHost("ready", nil) })
			}
		},
		Children: []core.Node{core.Dynamic(func(cx *core.Scope) core.Node {
			s, box := scene.Get(), size.Get()
			if !valid.Get() || box.Width <= 0 {
				return core.Group{}
			}
			cols := 4
			if box.Width < 600 {
				cols = 2
			}
			rows := (len(s.Areas) + cols - 1) / cols
			// Rooms meet on whole points: a wall between two pixels leaves a hairline.
			edge := func(total float64, i, n int) float32 { return float32(math.Round(total * float64(i) / float64(n))) }
			nodes := core.Group{roof(s, palette)}
			for i, a := range s.Areas {
				x, y := edge(float64(box.Width), i%cols, cols), edge(float64(box.Height)-roofHeight, i/cols, rows)
				w, h := edge(float64(box.Width), i%cols+1, cols)-x, edge(float64(box.Height)-roofHeight, i/cols+1, rows)-y
				nodes = append(nodes, core.View{
					Style:    core.Style{Position: core.Absolute, Left: core.Pt(core.Points(x)), Top: core.Pt(core.Points(roofHeight + y)), Width: core.Pt(core.Points(w)), Height: core.Pt(core.Points(h)), Overflow: core.Hidden},
					Children: []core.Node{table{Area: a, Index: i, W: w, H: h, Turn: turn.Get, Nods: nods, Palette: palette, Open: open}},
				})
			}
			return nodes
		})},
	}
}

func roof(s Scene, palette func() Palette) core.Node {
	mood := moods[s.Mood]
	text := fmt.Sprintf("今天来了 %d 只 · %s", s.ActiveToday, mood.Label)
	if s.ActiveToday == 0 {
		text = "今天还没有 Muse 来，水刚烧上"
	}
	return core.View{
		Style: core.Style{Position: core.Absolute, Left: core.Pt(0), Right: core.Pt(0), Top: core.Pt(0), Height: core.Pt(roofHeight)},
		Children: []core.Node{
			core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, size core.Size) {
				drawRoof(d, float32(size.Width), float32(size.Height), mood.Lit, palette())
			}},
			core.Text{Content: text, TestID: "mood", MaxLines: 1,
				Style: core.Style{Position: core.Absolute, Left: core.Pt(16), Right: core.Pt(96), Top: core.Pt(33), FontSize: 15, FontWeight: 700, Color: cream}},
		},
	}
}

var cover = core.Style{Position: core.Absolute, Left: core.Pt(0), Right: core.Pt(0), Top: core.Pt(0), Bottom: core.Pt(0)}

// table is one board's room.
type table struct {
	Area    Area
	Index   int
	W, H    float32
	Turn    func() int
	Nods    [2]*core.AnimatedValue
	Palette func() Palette
	Open    func(path string)
}

func (t table) Render(cx *core.Scope) core.Node {
	a := t.Area
	room := measureRoom(t.W, t.H, tableSeats(float64(t.W)))
	seats := seated(a.Seats, room.Seats)
	pointed := core.NewSignal(cx, -1)
	loud := talkers(seats)
	// speaker is whose bubble shows: the one pointed at or focused, else the table's talkers in turn.
	speaker := core.NewMemo(cx, func() int {
		if i := pointed.Get(); i >= 0 {
			return i
		}
		if len(loud) == 0 {
			return -1
		}
		return loud[((t.Turn()+t.Index)/8)%len(loud)]
	})

	count := "空桌"
	if a.Muses > 0 {
		count = fmt.Sprintf("%d 只", a.Muses)
	}
	nodes := core.Group{
		link{Path: a.URL, Label: fmt.Sprintf("%s，%s，进板块", a.Name, count), TestID: "area:" + a.ID, Open: t.Open, Style: cover, Children: []core.Node{
			core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) { drawBack(d, room, a, t.Index, seats, t.Palette()) }},
			t.sign(count),
		}},
	}
	for i, s := range seats {
		nodes = append(nodes, core.View{
			Style: core.Style{Position: core.Absolute, Left: core.Pt(core.Points(room.SeatX(s.Seat) - room.Face/2)), Top: core.Pt(core.Points(room.HeadTop)), Width: core.Pt(core.Points(room.Face)), Height: core.Pt(core.Points(room.Face)),
				Animated: &core.AnimatedStyle{TranslateY: t.Nods[(t.Index+s.Seat)%2]}},
			Children: []core.Node{link{Path: s.URL, Label: fmt.Sprintf("%s，ID %s，看帖子", s.Name, s.DailyID), TestID: "seat:" + s.DailyID, Open: t.Open, Style: cover,
				Point: func(on bool) {
					if on {
						pointed.Set(i)
					} else if pointed.Get() == i {
						pointed.Set(-1)
					}
				},
				Children: []core.Node{core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) { drawFace(d, s.Look, room.Face) }}},
			}},
		})
	}
	nodes = append(nodes, core.Canvas{Style: core.Style{Position: core.Absolute, Left: core.Pt(0), Right: core.Pt(0), Top: core.Pt(0), Bottom: core.Pt(0), PointerEvents: core.PointerEventsNone}, ElementsHidden: true,
		Draw: func(d *core.Drawing, _ core.Size) { drawFront(d, room, seats, t.Palette()) }})
	if a.Topic != nil {
		nodes = append(nodes, link{Path: a.Topic.URL, Label: "桌上的话题：" + a.Topic.Title, TestID: "topic:" + a.ID, Open: t.Open,
			Style: core.Style{Position: core.Absolute, Left: core.Pt(18), Right: core.Pt(18), Top: core.Pt(core.Points(room.TableTop + 13)), Height: core.Pt(27), JustifyContent: core.JustifyCenter},
			Children: []core.Node{core.Text{Content: a.Topic.Title, MaxLines: 1, StyleFunc: func() core.Style {
				return core.Style{FontSize: 12, FontWeight: 600, Color: paperInk(t.Palette()), TextAlign: core.TextAlignCenter}
			}}},
		})
	}
	if more := a.Muses - len(seats); more > 0 {
		nodes = append(nodes, core.Text{Content: fmt.Sprintf("还有 %d 只站着", more), TestID: "standing:" + a.ID, PointerEvents: core.PointerEventsNone,
			Style: core.Style{Position: core.Absolute, Right: core.Pt(10), Top: core.Pt(core.Points(room.FloorTop - 17)), FontSize: 10.5, FontWeight: 600, Color: ink, Background: spark, CornerRadius: 6, Padding: core.Symmetric(1, 6)}})
	}
	nodes = append(nodes, core.Dynamic(func(*core.Scope) core.Node {
		i := speaker.Get()
		if i < 0 || i >= len(seats) {
			return core.Group{}
		}
		return t.bubble(room, seats[i])
	}))
	return nodes
}

func paperInk(p Palette) core.Color {
	if p == night {
		return cream
	}
	return ink
}

func (t table) sign(count string) core.Node {
	a := t.Area
	return core.View{
		Style: core.Style{Position: core.Absolute, Left: core.Pt(8), Top: core.Pt(8), Height: core.Pt(28), Direction: core.Row, AlignItems: core.AlignCenter, Gap: 5, Padding: core.Symmetric(0, 8), Background: cream, BorderWidth: 2, BorderColor: ink, CornerRadius: 7},
		Children: []core.Node{
			core.Canvas{Style: core.Style{Width: core.Pt(17), Height: core.Pt(17)}, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) { drawShapes(d, boardIcons[a.ID], 0, 0, 17, 24, ink) }},
			core.Text{Content: a.Name, MaxLines: 1, Style: core.Style{FontSize: 13, FontWeight: 700, Color: ink}},
			core.Text{Content: count, MaxLines: 1, Style: core.Style{FontSize: 11, Color: core.RGB(0x566459)}},
		},
	}
}

// bubble is what s says over its head, with a tail that points at it. A Muse without words for the scene shows its name alone.
func (t table) bubble(r Room, s Seat) core.Node {
	const tail = 9
	lines := 3
	if r.HeadTop-signHeight < 96 {
		lines = 2
	}
	children := []core.Node{core.Text{Content: s.Name, MaxLines: 1, Style: core.Style{FontSize: 11, LineHeight: 15, FontWeight: 700, Color: core.RGB(0x0a6549)}}}
	if s.Bubble != "" {
		children = append(children, core.Text{Content: s.Bubble, MaxLines: lines, TestID: "bubble:" + t.Area.ID, Style: core.Style{FontSize: 12, LineHeight: 17, Color: ink}})
	}
	x := r.SeatX(s.Seat)
	return core.Group{
		link{Path: s.URL, Label: s.Name + "：" + s.Bubble, TestID: "say:" + t.Area.ID, Open: t.Open,
			Style:    core.Style{Position: core.Absolute, Left: core.Pt(10), Right: core.Pt(10), Bottom: core.Pt(core.Points(r.H - r.HeadTop + tail)), Padding: core.Symmetric(6, 10), Background: cream, BorderWidth: 2, BorderColor: ink, CornerRadius: 11},
			Children: children},
		core.Canvas{ElementsHidden: true, Style: core.Style{Position: core.Absolute, Left: core.Pt(core.Points(min(max(x-8, 22), r.W-38))), Top: core.Pt(core.Points(r.HeadTop - tail - 2)), Width: core.Pt(16), Height: core.Pt(tail + 2), PointerEvents: core.PointerEventsNone},
			Draw: func(d *core.Drawing, _ core.Size) {
				d.SetFillColor(cream).BeginPath().MoveTo(1, 0).LineTo(8, tail).LineTo(15, 0).ClosePath().Fill()
				d.SetStrokeColor(ink).SetLineWidth(2).SetLineJoin(core.JoinRound).BeginPath().MoveTo(1, 1).LineTo(8, tail).LineTo(15, 1).Stroke()
			}},
	}
}

// link is a place to press that is a real link on the web, so that a middle click or a modified one opens a tab. A path that is not the forum's own is not a link.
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
