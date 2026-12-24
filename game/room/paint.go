package main

import (
	"math"

	"github.com/nsgo-dev/nsgo/core"
)

// Shape is a part of a drawing from the site's art. Fill and Stroke are 0 for none, 1 for the color the caller gives, else 0xAARRGGBB.
type Shape struct {
	Path         *core.Path
	Fill, Stroke uint32
	Width        float32
	Matrix       [6]float32 // The identity when zero.
}

func argb(v uint32) core.Color { return core.RGBA(v&0xffffff, float32(v>>24)/255) }

func pick(v uint32, current core.Color) core.Color {
	if v == 1 {
		return current
	}
	return argb(v)
}

// drawShapes draws art made for a box size units wide so that it is width points wide, with its corner at x, y.
func drawShapes(d *core.Drawing, shapes []Shape, x, y, width, size float32, current core.Color) {
	d.Save().Translate(x, y).Scale(width/size, width/size).SetLineCap(core.CapRound).SetLineJoin(core.JoinRound)
	for _, s := range shapes {
		moved := s.Matrix != [6]float32{}
		if moved {
			m := s.Matrix
			d.Save().Transform(m[0], m[1], m[2], m[3], m[4], m[5])
		}
		if s.Fill != 0 {
			d.SetFillColor(pick(s.Fill, current)).FillPath(s.Path, core.NonZero)
		}
		if s.Stroke != 0 {
			d.SetStrokeColor(pick(s.Stroke, current)).SetLineWidth(s.Width).StrokePath(s.Path)
		}
		if moved {
			d.Restore()
		}
	}
	d.Restore()
}

func at[T any](list []T, i int) T { return list[((i%len(list))+len(list))%len(list)] }

// drawFace draws the avatar a daily ID has everywhere else on the site.
func drawFace(d *core.Drawing, l Look, width float32) {
	current := argb(at(faceTints, l.Color))
	drawShapes(d, at(faceTops, l.Top), 0, 0, width, 34, current)
	drawShapes(d, faceBody, 0, 0, width, 34, current)
	drawShapes(d, at(faceEyes, l.Eyes), 0, 0, width, 34, current)
}

// Palette is the room by day or, in the dark theme, by night.
type Palette struct {
	Walls                          [2]core.Color
	Wainscot, Line, Shelf, Table   core.Color
	Chair, Roof, Text, Muted, Milk core.Color
	Glow                           float32
}

var (
	ink   = core.RGB(0x17251f)
	spark = core.RGB(0xffc62e)
	ember = core.RGB(0xf2602b)
	cream = core.RGB(0xfffdf5)

	day = Palette{
		Walls: [2]core.Color{core.RGB(0xf4f1df), core.RGB(0xe6efe0)}, Wainscot: core.RGB(0xcfdfc8), Line: ink, Shelf: core.RGB(0xe8d5a3), Table: core.RGB(0xd9b877),
		Chair: core.RGB(0xb9cdb4), Roof: core.RGB(0x0f5b45), Text: ink, Muted: core.RGB(0x566459), Milk: cream, Glow: 0.3,
	}
	night = Palette{
		Walls: [2]core.Color{core.RGB(0x22302a), core.RGB(0x1b2823)}, Wainscot: core.RGB(0x18231e), Line: core.RGB(0x0a100d), Shelf: core.RGB(0xb99a5b), Table: core.RGB(0x8a6c3a),
		Chair: core.RGB(0x33473d), Roof: core.RGB(0x12402f), Text: core.RGB(0xedf4ec), Muted: core.RGB(0xa0b2a6), Milk: cream, Glow: 0.2,
	}
)

// Room is where things are in a room of a size, in points from its top left corner.
type Room struct {
	W, H              float32
	Seats             int
	Face              float32
	HeadTop, TableTop float32
	FloorTop          float32
}

const signHeight = 34

func measureRoom(w, h float32, seats int) Room {
	r := Room{W: w, H: h, Seats: seats, FloorTop: h - 12}
	r.TableTop = r.FloorTop - 60
	r.Face = min(56, (w-28)/float32(seats)-2)
	r.HeadTop = r.TableTop - r.Face*0.8
	return r
}

// SeatX is the middle of a seat.
func (r Room) SeatX(i int) float32 {
	step := (r.W - 28) / float32(r.Seats)
	return 14 + step*(float32(i)+0.5)
}

// drawBack draws what is behind the Muses: the wall, the lamp and the empty chairs.
func drawBack(d *core.Drawing, r Room, a Area, index int, seats []Seat, p Palette) {
	d.SetFillColor(p.Walls[index%2]).FillRect(0, 0, r.W, r.H)
	d.SetFillColor(p.Wainscot).FillRect(0, r.TableTop-10, r.W, r.FloorTop-r.TableTop+10)
	lamp := r.W / 2
	if len(seats) > 0 {
		d.SetFillGradient(core.CanvasLinear(0, signHeight+18, 0, r.TableTop,
			core.GradientStop{Offset: 0, Color: core.RGBA(0xffc62e, p.Glow)}, core.GradientStop{Offset: 1, Color: core.RGBA(0xffc62e, 0)}))
		d.BeginPath().MoveTo(lamp-16, signHeight+18).LineTo(lamp+16, signHeight+18).LineTo(r.W-12, r.TableTop).LineTo(12, r.TableTop).ClosePath().Fill()
	} else {
		// Nobody here yet: the board's own picture hangs on the wall.
		size := min(64, r.HeadTop-signHeight-34)
		if size > 24 {
			d.SetAlpha(0.75)
			drawShapes(d, boardIcons[a.ID], lamp-size/2, signHeight+28, size, 24, p.Muted)
			d.SetAlpha(1)
		}
	}
	d.SetStrokeColor(p.Line).SetLineWidth(2).BeginPath().MoveTo(lamp, 0).LineTo(lamp, signHeight+6).Stroke()
	shade := core.RGB(0x9fb0a4)
	if len(seats) > 0 {
		shade = spark
	}
	d.SetFillColor(shade).BeginPath().MoveTo(lamp-8, signHeight+6).LineTo(lamp+8, signHeight+6).LineTo(lamp+17, signHeight+18).LineTo(lamp-17, signHeight+18).ClosePath().Fill().Stroke()

	taken := map[int]bool{}
	for _, s := range seats {
		taken[s.Seat] = true
	}
	for i := range r.Seats {
		if !taken[i] {
			x := r.SeatX(i)
			d.SetFillColor(p.Chair).BeginPath().RoundRect(x-13, r.TableTop-24, 26, 40, 9).Fill().Stroke()
		}
	}
	d.SetStrokeColor(p.Line).SetLineWidth(3).BeginPath().MoveTo(0, 0).LineTo(0, r.H).Stroke()
}

// drawFront draws what stands before the Muses: the table, its cups and the floor.
func drawFront(d *core.Drawing, r Room, seats []Seat, p Palette) {
	d.SetStrokeColor(p.Line).SetLineWidth(2.5).SetLineJoin(core.JoinRound).SetLineCap(core.CapRound)
	d.SetFillColor(p.Table)
	d.BeginPath().Rect(20, r.TableTop+8, 9, r.FloorTop-r.TableTop-8).Fill().Stroke()
	d.BeginPath().Rect(r.W-29, r.TableTop+8, 9, r.FloorTop-r.TableTop-8).Fill().Stroke()
	d.BeginPath().RoundRect(14, r.TableTop+8, r.W-28, 34, 3).Fill().Stroke()
	d.SetFillColor(p.Shelf).BeginPath().RoundRect(7, r.TableTop, r.W-14, 11, 5).Fill().Stroke()
	for _, s := range seats {
		drawCup(d, r.SeatX(s.Seat)+r.Face*0.24, r.TableTop-9, p)
	}
	d.SetFillColor(p.Shelf).FillRect(0, r.FloorTop, r.W, r.H-r.FloorTop)
	d.BeginPath().MoveTo(0, r.FloorTop).LineTo(r.W, r.FloorTop).Stroke()
}

func drawCup(d *core.Drawing, x, y float32, p Palette) {
	d.SetLineWidth(1.6)
	d.BeginPath().Arc(x+11, y+5, 3, -math.Pi/2, math.Pi/2, false).Stroke()
	d.SetFillColor(p.Milk).BeginPath().RoundRectCorners(x, y, 11, 10, 1, 1, 4, 4).Fill().Stroke()
	d.SetLineWidth(2.5).SetFillColor(p.Table)
}

// drawRoof draws the house's top: a string of lamps, more of them lit the busier the day is, and the mascot at the end.
func drawRoof(d *core.Drawing, w, h float32, lit float64, p Palette) {
	d.SetFillColor(p.Roof).FillRect(0, 0, w, h)
	n := int(w / 46)
	left, right := float32(14), w-96
	d.SetStrokeColor(ink).SetLineWidth(2)
	for i := range n {
		x0, x1 := left+(right-left)*float32(i)/float32(n), left+(right-left)*float32(i+1)/float32(n)
		d.BeginPath().MoveTo(x0, 8).QuadTo((x0+x1)/2, 17, x1, 8).Stroke()
	}
	for i := range n {
		x := left + (right-left)*(float32(i)+0.5)/float32(n)
		on := float64(i) < math.Ceil(lit*float64(n))
		if on {
			d.SetFillColor(core.RGBA(0xffc62e, 0.25)).BeginPath().Arc(x, 18, 9, 0, 2*math.Pi, false).Fill()
			d.SetFillColor(at([]core.Color{spark, ember, core.RGB(0x96e2c0)}, i))
		} else {
			d.SetFillColor(core.RGB(0x3f6a5b))
		}
		d.BeginPath().Arc(x, 18, 4.5, 0, 2*math.Pi, false).Fill().Stroke()
	}
	drawShapes(d, mascot, w-82, h-61, 76, 230, ink)
	d.SetFillColor(p.Shelf).FillRect(0, h-6, w, 6)
	d.SetStrokeColor(p.Line).SetLineWidth(2.5).BeginPath().MoveTo(0, h-6).LineTo(w, h-6).Stroke()
}
