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
			beat := time.Duration(1400+i*380) * time.Millisecond
			run := cx.StartAnimation(core.Loop(core.Sequence(
				core.Timing(v, -1.2, core.TimingConfig{Duration: beat, Easing: core.BezierEasing(core.EaseInOut)}),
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

// zoneSlot defines normalized architectural coordinates (0..1) and perspective depth for one area.
type zoneSlot struct {
	x, y, w, h, depth float32
}

// Asymmetric staggered floor plan for wide screens: breaks the 4x2 grid with three depth planes,
// compressed cozy vertical rhythm, varied zone widths, and zero bounding-box overlap between zones.
var widePlan = [8]zoneSlot{
	// Back-left oak café bar (recessed, closer to back espresso bar)
	{x: .008, y: .182, w: .236, h: .364, depth: .97},
	// Mid-center-left deep green sofa & terracotta chair lounge (stepped forward & wider)
	{x: .248, y: .222, w: .270, h: .368, depth: 1.01},
	// Back-center-right studio workstation (recessed)
	{x: .522, y: .182, w: .226, h: .362, depth: .97},
	// Mid-right library reading nook beside bookshelf (stepped forward)
	{x: .752, y: .222, w: .240, h: .368, depth: 1.01},
	// Front-left round tea table gathering (pulled closer to compress the middle aisle)
	{x: .008, y: .552, w: .238, h: .438, depth: 1.05},
	// Front-center-left observatory bench (staggered lower below sofa)
	{x: .250, y: .596, w: .266, h: .394, depth: 1.05},
	// Mid-front-center-right press bulletin corner (pulled higher into open pocket)
	{x: .520, y: .550, w: .228, h: .400, depth: 1.01},
	// Front-right tatami cushion pit & sleeping cat (generous circular mat)
	{x: .752, y: .596, w: .240, h: .394, depth: 1.05},
}

// Staggered meandering 2-column floor plan for tall phone viewports.
var phonePlan = [8]zoneSlot{
	{x: .012, y: .126, w: .480, h: .204, depth: .96},
	{x: .504, y: .144, w: .484, h: .208, depth: .98},
	{x: .012, y: .338, w: .480, h: .204, depth: .98},
	{x: .504, y: .360, w: .484, h: .208, depth: 1.00},
	{x: .012, y: .550, w: .482, h: .212, depth: 1.02},
	{x: .504, y: .576, w: .484, h: .204, depth: 1.02},
	{x: .012, y: .770, w: .480, h: .208, depth: 1.02},
	{x: .504, y: .786, w: .484, h: .208, depth: 1.04},
}

// Follow the tall and short stage sizes from the page, including narrow tablets.
func floorPlan(s Scene, w, h float32, dark bool, turn func() int, nods [2]*core.AnimatedValue, open func(string)) core.Node {
	phone := h > 800
	wall := float32(142)
	if phone {
		wall = 122
	}
	// Resolve seat capacity consistently across the room.
	capacity := tableSeats(float64(w) / 4)
	if phone {
		capacity = 3
	}
	round := func(v float32) float32 { return float32(math.Round(float64(v))) }

	var tables []table
	talking := 0
	for i, a := range s.Areas {
		var slot zoneSlot
		if phone && i < len(phonePlan) {
			slot = phonePlan[i]
		} else if !phone && i < len(widePlan) {
			slot = widePlan[i]
		} else {
			// Fallback if more than 8 areas ever appear.
			cols := 4
			if phone {
				cols = 2
			}
			rows := (len(s.Areas) + cols - 1) / cols
			slot = zoneSlot{
				x: float32(i%cols) / float32(cols),
				y: .20 + .78*float32(i/cols)/float32(rows),
				w: 1 / float32(cols),
				h: .78 / float32(rows),
				depth: 1,
			}
		}
		tx, ty, tw, th := round(slot.x*w), round(slot.y*h), round(slot.w*w), round(slot.h*h)
		r := measureRoomDepth(a.ID, tw, th, capacity, slot.depth)
		seats := seated(a.Seats, r.Seats)
		t := table{Area: a, Index: i, X: tx, Y: ty, Room: r, Seats: seats, Dark: dark, Open: open, Nods: nods, Turn: turn, Order: talking}
		t.Loud = talkers(seats)
		if len(t.Loud) > 0 {
			talking++
		}
		tables = append(tables, t)
	}

	// Sort canvas draw order by vertical base so front zones naturally layer over back zones.
	drawOrder := make([]table, len(tables))
	copy(drawOrder, tables)
	for i := 0; i < len(drawOrder); i++ {
		for j := i + 1; j < len(drawOrder); j++ {
			if drawOrder[j].Y+drawOrder[j].Room.Base < drawOrder[i].Y+drawOrder[i].Room.Base {
				drawOrder[i], drawOrder[j] = drawOrder[j], drawOrder[i]
			}
		}
	}

	nodes := core.Group{
		core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) {
			b := brush{d, dark}
			b.interior(w, h, wall, s.Mood)
			for _, t := range drawOrder {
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
	style := frame(x, y+3, sw, 18)
	style.FontSize, style.LineHeight, style.FontWeight, style.Color, style.TextAlign = 12, 18, 600, cream, core.TextAlignCenter
	if sw < 156 {
		style.FontSize = 11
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
	k := r.museScale()
	mid := float32(r.Seats-1) / 2
	// Sort occupied seats back-to-front by Y so front characters naturally overlap back ones,
	// and central tables layer accurately between back and front seats.
	seatOrder := make([]int, len(t.Seats))
	seatY := make([]float32, len(t.Seats))
	for i, s := range t.Seats {
		seatOrder[i] = i
		_, seatY[i] = r.Seat(s.Seat)
	}
	for i := 0; i < len(seatOrder); i++ {
		for j := i + 1; j < len(seatOrder); j++ {
			if seatY[seatOrder[j]] < seatY[seatOrder[i]] {
				seatOrder[i], seatOrder[j] = seatOrder[j], seatOrder[i]
			}
		}
	}
	tableY, hasTable := midTableThreshold(r)
	tableDrawn := false
	emitTable := func() {
		if !hasTable || tableDrawn {
			return
		}
		tableDrawn = true
		ts := cover
		ts.PointerEvents = core.PointerEventsNone
		nodes = append(nodes, core.Canvas{Style: ts, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) {
			brush{d, t.Dark}.furnishTable(r)
		}})
	}

	// Generous character canvas in local plush space (torso -50..+50, height 0..132) so waving arms and low props never clip.
	const (
		plushMinX = float32(-78)
		plushMinY = float32(-6)
		plushW    = float32(160)
		plushH    = float32(144)
	)
	for _, i := range seatOrder {
		if hasTable && !tableDrawn && seatY[i] > tableY {
			emitTable()
		}
		s := t.Seats[i]
		x, y := r.Seat(s.Seat)
		hitL, hitT, hitW, hitH := r.museHitRect(x, y)
		// Subtle gaze toward table center makes conversations feel natural.
		lookDir := float32(0)
		if float32(s.Seat) < mid {
			lookDir = 1
		} else if float32(s.Seat) > mid {
			lookDir = -1
		}
		// Position the unified character canvas relative to the hit box so the whole plush body + limbs bob gently together.
		canvasBox := frame((plushMinX+54)*k, plushMinY*k, plushW*k, plushH*k)
		canvasBox.Animated = &core.AnimatedStyle{TranslateY: t.Nods[(t.Index+s.Seat)%2]}
		canvasBox.PointerEvents = core.PointerEventsNone
		seatIdx := s.Seat
		look := s.Look
		nodes = append(nodes, link{Path: s.URL, Label: fmt.Sprintf("%s，ID %s，看帖子", s.Name, s.DailyID), TestID: "seat:" + s.DailyID, Open: t.Open,
			Style: frame(hitL, hitT, hitW, hitH), Point: point(i),
			Children: []core.Node{core.View{Style: canvasBox, Children: []core.Node{
				core.Canvas{Style: cover, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) {
					brush{d, t.Dark}.plushMuse(look, k, plushMinX, plushMinY, r.ID, seatIdx, lookDir, false)
				}},
			}}},
		})
		// Keep the speech link immediately after its speaker in tab order.
		idx := i
		nodes = append(nodes, core.Dynamic(func(*core.Scope) core.Node {
			if speaker.Get() != idx {
				return core.Group{}
			}
			return t.bubble(s, point(idx), func() bool { return pointed.Get() == idx })
		}))
	}
	emitTable()
	if a.Topic != nil {
		// Quiet receding caption slip tucked cleanly beneath the small nameplate.
		style := frame(4, r.plaqueY()+23, r.W-8, 19)
		style.JustifyContent, style.AlignItems = core.JustifyCenter, core.AlignCenter
		color, paper := core.RGBA(0x3b4d43, .88), core.RGBA(0xf8f4ea, .64)
		dotColor := core.RGBA(0x4b7866, .80)
		if t.Dark {
			color, paper = core.RGBA(0xc2d1c8, .84), core.RGBA(0x16221d, .62)
			dotColor = core.RGBA(0x74a991, .75)
		}
		note := core.Style{
			MaxWidth: core.Pt(core.Points(r.W - 8)), Padding: core.Symmetric(1.5, 6), CornerRadius: 4,
			Background: paper, Direction: core.Row, AlignItems: core.AlignCenter, Gap: 4,
		}
		nodes = append(nodes, link{Path: a.Topic.URL, Label: "桌上的话题：" + a.Topic.Title, TestID: "topic:" + a.ID, Open: t.Open, Style: style,
			Children: []core.Node{core.View{Style: note, Children: []core.Node{
				core.View{Style: core.Style{Width: core.Pt(4), Height: core.Pt(4), FlexShrink: core.Shrink(0), CornerRadius: 2, Background: dotColor}},
				core.Text{Content: a.Topic.Title, MaxLines: 1, Style: core.Style{FlexShrink: core.Shrink(1), FontSize: 10.5, LineHeight: 14, Color: color}},
			}}}})
	}
	return nodes
}

// sign renders a compact, refined studio nameplate that recedes behind the characters and furniture.
func (t table) sign(count string) core.Node {
	a, r := t.Area, t.Room
	style := frame(0, r.plaqueY(), r.W, 21)
	style.Direction, style.JustifyContent = core.Row, core.JustifyCenter

	bg := core.RGBA(0xfbf8f0, .90)
	border := core.RGBA(0x2d5345, .24)
	nameColor := core.RGB(0x1b3c30)
	iconColor := core.RGB(0x225140)
	mutedColor := core.RGB(0x5c7065)
	standColor := core.RGB(0xa65c1e)
	if t.Dark {
		bg = core.RGBA(0x172620, .88)
		border = core.RGBA(0x88b59f, .24)
		nameColor = core.RGB(0xe6eee8)
		iconColor = core.RGB(0x95cfb5)
		mutedColor = core.RGB(0x92a89d)
		standColor = core.RGB(0xebb95e)
	}

	group := core.Style{
		Direction: core.Row, AlignItems: core.AlignCenter, Gap: 4, Padding: core.Symmetric(0, 7),
		Background: bg, BorderWidth: 1, BorderColor: border, CornerRadius: 6,
	}
	parts := []core.Node{
		core.Canvas{Style: core.Style{Width: core.Pt(13), Height: core.Pt(13)}, ElementsHidden: true, Draw: func(d *core.Drawing, _ core.Size) {
			drawShapes(d, boardIcons[a.ID], 0, 0, 13, 24, iconColor)
		}},
		core.Text{Content: a.Name, MaxLines: 1, Style: core.Style{FontSize: 11.5, FontWeight: 700, Color: nameColor}},
	}
	more := a.Muses - len(t.Seats)
	if more > 0 && r.W < 200 {
		group.Gap = 3
		group.Padding = core.Symmetric(0, 5)
		if r.W < 164 {
			parts = parts[1:]
		}
	}
	if more > 0 {
		count += " ·"
	}
	if more == 0 || r.W >= 200 {
		parts = append(parts, core.Text{Content: count, MaxLines: 1, Style: core.Style{FontSize: 10, Color: mutedColor}})
	}
	if more > 0 {
		parts = append(parts, core.Text{Content: fmt.Sprintf("%d 只站着", more), TestID: "standing:" + a.ID, MaxLines: 1, Style: core.Style{FontSize: 10, FontWeight: 600, Color: standColor}})
	}
	return core.View{Style: style, Children: []core.Node{core.View{Style: group, Children: parts}}}
}

func (t table) bubble(s Seat, point func(bool), active func() bool) core.Node {
	r := t.Room
	x, _ := r.Seat(s.Seat)
	w := min(136, r.W-12)
	content := s.Bubble
	if content == "" {
		content = s.Name
		w = min(w, 102)
	}
	left := min(max(6, x-w/2), r.W-w-6)
	base, tail := r.bubbleBase(s.Seat)
	tip := frame(x-6, base-1, 12, tail+1)
	tip.PointerEvents = core.PointerEventsNone
	background := core.RGBA(0xfffdf7, .96)
	border := core.RGBA(0x2d5345, .20)
	if t.Dark {
		background = core.RGBA(0xf4efe3, .95)
		border = core.RGBA(0x16241e, .35)
	}
	return core.Group{
		link{Path: s.URL, Label: s.Name + "：" + s.Bubble, TestID: "say:" + t.Area.ID, Open: t.Open, Point: point,
			Style: core.Style{
				Position: core.Absolute, Left: core.Pt(core.Points(left)), Width: core.Pt(core.Points(w)),
				Bottom: core.Pt(core.Points(r.H - base)), Padding: core.Symmetric(4, 8),
				Background: background, BorderWidth: 1, BorderColor: border, CornerRadius: 9,
			},
			Children: []core.Node{core.Dynamic(func(*core.Scope) core.Node {
				line := content
				if active() && s.Bubble != "" {
					line = s.Name + " · " + s.Bubble
				}
				return core.Text{Content: line, MaxLines: 2, TestID: "bubble:" + t.Area.ID, Style: core.Style{FontSize: 11, LineHeight: 14.5, Color: ink}}
			})}},
		core.Canvas{ElementsHidden: true, Style: tip, Draw: func(d *core.Drawing, _ core.Size) {
			d.SetFillColor(background).BeginPath().MoveTo(1, 0).LineTo(6, tail+1).LineTo(11, 0).ClosePath().Fill()
			d.SetStrokeColor(border).SetLineWidth(1).BeginPath().MoveTo(1, 0).LineTo(6, tail+1).LineTo(11, 0).Stroke()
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
