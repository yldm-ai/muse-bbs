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

// All dimensions are CSS points. The same seat centres position the upholstered
// seats, their shadows, the moving heads, and the links in the host page.
type Room struct {
	ID               string
	W, H, Step, Base float32
	Seats            int
}

func measureRoom(id string, w, h float32, n int) Room {
	step := min(48, (w-26)/float32(n))
	base := h - 109
	switch id {
	case "general":
		base += 5
	case "tech":
		base -= 5
	case "roast":
		base -= 6
	case "skills":
		base += 3
	case "help":
		base -= 9
	case "news":
		base -= 10
	case "owner-watch":
		base += 4
	}
	return Room{id, w, h, step, base, n}
}

func (r Room) Seat(i int) (x, y float32) {
	pos := float32(i) - float32(r.Seats-1)/2
	x, y = r.W/2+pos*r.Step, r.Base
	switch r.ID {
	case "help", "skills":
		if i < r.Seats/2 {
			pos = -pos
		}
		curve := pos * pos * 5
		if r.Seats == 3 {
			curve = pos * 17
		}
		if r.ID == "skills" {
			curve *= -0.58
		}
		y += curve
	case "chat":
		y += float32((i+1)%2)*16 - 10
	case "news":
		y += float32(i%2) * 9
	}
	return
}
func (r Room) scale() float32   { return r.Step / 48 }
func (r Room) plaqueY() float32 { return r.Base + 45 }

// A neighbour further back on a curved bench can be taller on screen.
// Keep the whole rectangle above the decorations, then extend just the tail.
func (r Room) bubbleBase(i int) (float32, float32) {
	_, y := r.Seat(i)
	top := y - 54*r.scale()
	base := top - 10
	for j := range r.Seats {
		_, other := r.Seat(j)
		base = min(base, other-54*r.scale()-5)
	}
	return base, top - base - 2
}

var (
	ink   = core.RGB(0x17251f)
	cream = core.RGB(0xfffaf0)
)

type brush struct {
	*core.Drawing
	dark bool
}

func (b brush) tone(day, night uint32) uint32 {
	if b.dark {
		return night
	}
	return day
}
func (b brush) box(x, y, w, h, r float32, c uint32) {
	b.SetFillColor(core.RGB(c)).BeginPath().RoundRect(x, y, w, h, r).Fill()
}
func (b brush) line(x, y, u, v, w float32, c uint32) {
	b.SetStrokeColor(core.RGB(c)).SetLineWidth(w).BeginPath().MoveTo(x, y).LineTo(u, v).Stroke()
}
func (b brush) oval(x, y, rx, ry float32, c uint32) {
	b.Save().Translate(x, y).Scale(1, ry/rx).SetFillColor(core.RGB(c)).BeginPath().Arc(0, 0, rx, 0, 2*math.Pi, false).Fill().Restore()
}
func (b brush) dot(x, y, r float32, c uint32) { b.oval(x, y, r, r, c) }
func (b brush) fade(x, y, w, h, r float32, top, bottom uint32) {
	b.SetFillGradient(core.CanvasLinear(x, y, x, y+h, core.GradientStop{Offset: 0, Color: core.RGB(top)}, core.GradientStop{Offset: 1, Color: core.RGB(bottom)})).BeginPath().RoundRect(x, y, w, h, r).Fill()
}

// Soft pools of light and contact shadows use translucent falloff on both axes.
func (b brush) pool(x, y, rx, ry float32, c uint32, opacity float32) {
	b.Save().Translate(x, y).Scale(1, ry/rx).SetFillGradient(core.CanvasRadial(0, 0, 0, 0, 0, rx,
		core.GradientStop{Offset: 0, Color: core.RGBA(c, opacity)},
		core.GradientStop{Offset: .48, Color: core.RGBA(c, opacity*.53)},
		core.GradientStop{Offset: 1, Color: core.RGBA(c, 0)})).FillRect(-rx, -rx, 2*rx, 2*rx).Restore()
}
func (b brush) shadow(x, y, rx, ry float32) {
	b.pool(x+2, y+1, rx, ry, 0x260f1d, .5)
}

func (b brush) cup(x, y, s float32, c uint32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.oval(1, 0, 8, 2, 0x88442f)
	b.dot(6, -5, 3.6, c)
	b.dot(6, -5, 1.85, 0xb07653)
	b.box(-5, -10, 11, 11, 3, c)
	b.oval(.5, -9.5, 5.4, 1.6, 0xfff4d6)
	b.oval(.5, -9.4, 4.3, 1.1, 0x784334)
	b.Restore()
}

// The site supplies the speech-bubble silhouette, expressions and accessories.
// The head can nod while the lap, paws and contact shadow stay on the seat.
func (b brush) head(l Look, width float32) {
	current := argb(at(faceTints, l.Color))
	b.Save().Scale(width/48, width/48)
	drawShapes(b.Drawing, at(faceTops, l.Top), 0, 0, 48, 34, current)
	drawShapes(b.Drawing, faceBody, 0, 0, 48, 34, current)
	drawShapes(b.Drawing, at(faceEyes, l.Eyes), 0, 0, 48, 34, current)
	// Warm reflected light on the upper edge and a soft shaded chin.
	b.Save().Scale(48.0/34, 48.0/34).ClipPath(faceBody[0].Path, core.NonZero)
	b.pool(11, 12, 15, 11, 0xfffbd5, .27)
	b.pool(20, 31, 17, 9, 0x8e4434, .29)
	b.Restore()
	b.SetAlpha(.54)
	b.oval(12, 33, 3.2, 1.6, 0xf67547)
	b.oval(36, 33, 3.2, 1.6, 0xf67547)
	b.SetAlpha(.75)
	b.line(12, 21, 15, 18.5, 2.3, 0xffffff)
	b.dot(18, 17, 1, 0xffffff)
	b.SetAlpha(1)
	b.SetStrokeColor(ink).SetLineWidth(1.6).BeginPath().MoveTo(21.7, 32.3).QuadTo(24, 34.7, 26.3, 32.3).Stroke()
	b.Restore()
}
func (b brush) body(x, y, s float32, l Look, id string) {
	b.Save().Translate(x, y).Scale(s, s)
	c := at(faceTints, l.Color) & 0xffffff
	const edge = 0x25322b
	b.shadow(0, 3, 25, 8)
	b.oval(0, -6, 13, 12, edge)
	b.oval(0, -7, 11, 11, c)
	b.oval(0, -3, 7.5, 6, 0xfff0cd)
	for _, side := range []float32{-1, 1} {
		b.oval(8*side, 4, 5.8, 5.5, edge)
		b.oval(8*side, 4, 3.8, 3.4, c)
	}
	if id == "skills" || id == "news" {
		b.box(-10, -8, 20, 10, 2, 0x633828)
		b.box(-9, -7, 18, 7, 1, 0xffefc6)
		b.line(0, -6, 0, 0, 1, 0xb78658)
		b.line(-6, -4, -3, -4, 1, 0xb78658)
		b.line(3, -4, 6, -4, 1, 0xb78658)
	} else if l.Top%2 == 0 || id == "general" {
		b.cup(-1, 1, .95, at([]uint32{0xf5ac51, 0x83b8ad, 0xfffbee}, l.Color))
	}
	for _, side := range []float32{-1, 1} {
		b.oval(10*side, -5, 4.6, 4.2, edge)
		b.oval(10*side, -5, 2.9, 2.5, c)
	}
	b.Restore()
}
