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

func mixRGB(a, b uint32, t float32) uint32 {
	ar, ag, ab := float32((a>>16)&0xff), float32((a>>8)&0xff), float32(a&0xff)
	br, bg, bb := float32((b>>16)&0xff), float32((b>>8)&0xff), float32(b&0xff)
	r := uint32(math.Round(float64(ar + (br-ar)*t)))
	g := uint32(math.Round(float64(ag + (bg-ag)*t)))
	bl := uint32(math.Round(float64(ab + (bb-ab)*t)))
	return (r << 16) | (g << 8) | bl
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

// drawSoftShapes draws site art with warm deep-forest architectural ink and balanced stroke weight:
// crisp enough to preserve mascot charm and readability, softer than pure black stickers.
func drawSoftShapes(d *core.Drawing, shapes []Shape, x, y, width, size float32, current, softInk core.Color, strokeScale float32, dark bool) {
	d.Save().Translate(x, y).Scale(width/size, width/size).SetLineCap(core.CapRound).SetLineJoin(core.JoinRound)
	for _, s := range shapes {
		moved := s.Matrix != [6]float32{}
		if moved {
			m := s.Matrix
			d.Save().Transform(m[0], m[1], m[2], m[3], m[4], m[5])
		}
		if s.Fill != 0 {
			fill := pick(s.Fill, current)
			if s.Fill == 0xff17251f {
				fill = softInk
			} else if dark && s.Fill != 1 && (s.Fill>>24) == 0xff {
				fill = core.RGB(mixRGB(s.Fill&0xffffff, 0x26322b, .10))
			}
			d.SetFillColor(fill).FillPath(s.Path, core.NonZero)
		}
		if s.Stroke != 0 {
			stroke := pick(s.Stroke, current)
			w := s.Width * strokeScale
			if s.Stroke == 0xff17251f {
				stroke = softInk
			} else if s.Stroke == 0xb3fffdf5 {
				w = s.Width * .82
			}
			d.SetStrokeColor(stroke).SetLineWidth(w).StrokePath(s.Path)
		}
		if moved {
			d.Restore()
		}
	}
	d.Restore()
}

func at[T any](list []T, i int) T { return list[((i%len(list))+len(list))%len(list)] }

// Room describes one board's spatial footprint and seat geometry in CSS points.
type Room struct {
	ID               string
	W, H, Step, Base float32
	Seats            int
	Depth            float32 // Subtle perspective scale: ~0.97 back, 1.01 mid, 1.05 front.
}

func measureRoom(id string, w, h float32, n int) Room {
	return measureRoomDepth(id, w, h, n, 1)
}

func measureRoomDepth(id string, w, h float32, n int, depth float32) Room {
	if depth <= 0 {
		depth = 1
	}
	// Generous horizontal spacing so furniture and characters feel full, cozy, and prominent.
	step := min(47, (w-22)/float32(n))
	if id == "roast" {
		step = min(49, (w-28)/float32(n))
	} else if id == "help" {
		step = min(46, (w-24)/float32(n))
	} else if id == "owner-watch" {
		step = min(44, (w-36)/float32(n))
	}
	base := h - 88
	switch id {
	case "general":
		base = h - 84
	case "roast":
		base = h - 90
	case "tech":
		base = h - 82
	case "skills":
		base = h - 88
	case "help":
		if h < 225 {
			base = h - 94
		} else {
			base = h - 106
		}
	case "owner-watch":
		base = h - 86
	case "news":
		base = h - 84
	case "chat":
		base = h - 94
	}
	return Room{ID: id, W: w, H: h, Step: step, Base: base, Seats: n, Depth: depth}
}

// Seat returns the seated hip/seat center (x, y) for seat index i.
func (r Room) Seat(i int) (x, y float32) {
	pos := float32(i) - float32(r.Seats-1)/2
	x, y = r.W/2+pos*r.Step, r.Base
	switch r.ID {
	case "general":
		y += pos * pos * 1.6
	case "roast":
		// Asymmetric lounge: 3 seats on the deep-sage sofa (left-center), plus terracotta accent armchair & mustard pouf.
		if r.Seats == 5 {
			offsetsX := []float32{-1.92, -1.04, -.16, 1.00, 1.84}
			offsetsY := []float32{-3, -3, -3, 3, 12}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		} else {
			offsetsX := []float32{-.98, -.06, 1.04}
			offsetsY := []float32{-3, -3, 5}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		}
	case "tech":
		if i%2 == 1 {
			y -= 3
		} else {
			y += 4
		}
	case "skills":
		// Inward-curving reading circle around the round oak book table.
		if r.Seats == 5 {
			offsetsX := []float32{-1.86, -.96, 0, .96, 1.86}
			offsetsY := []float32{10, -4, -9, -4, 10}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		} else {
			offsetsX := []float32{-1.02, 0, 1.02}
			offsetsY := []float32{8, -7, 8}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		}
	case "help":
		// Genuine round-table horseshoe cluster wrapping around the ash tea table.
		if r.Seats == 5 {
			offsetsX := []float32{-1.74, -.92, 0, .92, 1.74}
			offsetsY := []float32{15, -7, -14, -7, 15}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		} else {
			offsetsX := []float32{-1.08, 0, 1.08}
			offsetsY := []float32{12, -10, 12}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		}
	case "owner-watch":
		y += float32(i%2)*3 - 1
	case "news":
		if r.Seats == 5 {
			offsetsY := []float32{-3, 7, -2, 8, -1}
			y += offsetsY[i]
		} else {
			offsetsY := []float32{-2, 7, -1}
			y += offsetsY[i]
		}
	case "chat":
		if r.Seats == 5 {
			offsetsX := []float32{-1.74, -.88, 0, .88, 1.74}
			offsetsY := []float32{10, -6, 6, -6, 10}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		} else {
			offsetsX := []float32{-1.0, 0, 1.0}
			offsetsY := []float32{7, -6, 7}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		}
	}
	return
}

// scale returns the character & furniture local scale factor (~15-18% fuller than round 3).
func (r Room) scale() float32 {
	base := min(1.12, r.Step/39)
	return base * r.Depth
}

// headWidth returns a cute, lively, well-proportioned head width (~40-42px on desktop,
// noticeably fuller and more expressive than round 3's 34px while cleaner than v2's 48px bobblehead).
func (r Room) headWidth() float32 {
	return min(r.Step*.94, 38.5*r.scale())
}

// headTop anchors the head chin (0.862 of headWidth) snugly onto the shoulders at every scale and depth.
func (r Room) headTop(y float32) float32 { return y - 10.5*r.scale() - .862*r.headWidth() }

func (r Room) plaqueY() float32 {
	lowest := r.Base
	for i := range r.Seats {
		_, y := r.Seat(i)
		if y > lowest {
			lowest = y
		}
	}
	py := lowest + 27*r.scale()
	if r.ID == "roast" || r.ID == "help" || r.ID == "chat" {
		py = lowest + 29*r.scale()
	}
	if py > r.H-44 {
		py = r.H - 44
	}
	return py
}

// Keep the speech bubble comfortably above all heads in the zone, extending just the small tail down to the speaker.
func (r Room) bubbleBase(i int) (float32, float32) {
	_, y := r.Seat(i)
	top := r.headTop(y)
	base := top - 6
	for j := range r.Seats {
		_, other := r.Seat(j)
		base = min(base, r.headTop(other)-3.5)
	}
	if base < 36 {
		base = 36
	}
	tail := max(4, top-base-1)
	return base, tail
}

var (
	ink   = core.RGB(0x1b2922)
	cream = core.RGB(0xfbf8ef)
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

func (b brush) softInkColor() core.Color {
	if b.dark {
		return core.RGB(0x19231e)
	}
	return core.RGB(0x26342d)
}

func (b brush) box(x, y, w, h, r float32, c uint32) {
	b.SetFillColor(core.RGB(c)).BeginPath().RoundRect(x, y, w, h, r).Fill()
}

func (b brush) boxAlpha(x, y, w, h, r float32, c uint32, a float32) {
	b.SetFillColor(core.RGBA(c, a)).BeginPath().RoundRect(x, y, w, h, r).Fill()
}

func (b brush) strokeBox(x, y, w, h, r, lw float32, c uint32) {
	b.SetStrokeColor(core.RGB(c)).SetLineWidth(lw).BeginPath().RoundRect(x, y, w, h, r).Stroke()
}

func (b brush) line(x, y, u, v, w float32, c uint32) {
	b.SetStrokeColor(core.RGB(c)).SetLineWidth(w).BeginPath().MoveTo(x, y).LineTo(u, v).Stroke()
}

func (b brush) lineAlpha(x, y, u, v, w float32, c uint32, a float32) {
	b.SetStrokeColor(core.RGBA(c, a)).SetLineWidth(w).BeginPath().MoveTo(x, y).LineTo(u, v).Stroke()
}

func (b brush) oval(x, y, rx, ry float32, c uint32) {
	if rx <= 0 || ry <= 0 {
		return
	}
	b.Save().Translate(x, y).Scale(1, ry/rx).SetFillColor(core.RGB(c)).BeginPath().Arc(0, 0, rx, 0, 2*math.Pi, false).Fill().Restore()
}

func (b brush) ovalAlpha(x, y, rx, ry float32, c uint32, a float32) {
	if rx <= 0 || ry <= 0 {
		return
	}
	b.Save().Translate(x, y).Scale(1, ry/rx).SetFillColor(core.RGBA(c, a)).BeginPath().Arc(0, 0, rx, 0, 2*math.Pi, false).Fill().Restore()
}

func (b brush) dot(x, y, r float32, c uint32) { b.oval(x, y, r, r, c) }

func (b brush) fade(x, y, w, h, r float32, top, bottom uint32) {
	b.SetFillGradient(core.CanvasLinear(x, y, x, y+h, core.GradientStop{Offset: 0, Color: core.RGB(top)}, core.GradientStop{Offset: 1, Color: core.RGB(bottom)})).BeginPath().RoundRect(x, y, w, h, r).Fill()
}

func (b brush) fadeH(x, y, w, h, r float32, left, right uint32) {
	b.SetFillGradient(core.CanvasLinear(x, y, x+w, y, core.GradientStop{Offset: 0, Color: core.RGB(left)}, core.GradientStop{Offset: 1, Color: core.RGB(right)})).BeginPath().RoundRect(x, y, w, h, r).Fill()
}

func (b brush) pool(x, y, rx, ry float32, c uint32, opacity float32) {
	if rx <= 0 || ry <= 0 {
		return
	}
	b.Save().Translate(x, y).Scale(1, ry/rx).SetFillGradient(core.CanvasRadial(0, 0, 0, 0, 0, rx,
		core.GradientStop{Offset: 0, Color: core.RGBA(c, opacity)},
		core.GradientStop{Offset: .45, Color: core.RGBA(c, opacity*.44)},
		core.GradientStop{Offset: 1, Color: core.RGBA(c, 0)})).FillRect(-rx, -rx, 2*rx, 2*rx).Restore()
}

// Grounded directional shadow: soft warm-umber ambient occlusion + cast shadow away from the windows.
func (b brush) shadow(x, y, rx, ry float32) {
	if b.dark {
		b.pool(x+1.5, y+1.5, rx*1.06, ry*1.12, 0x060b09, .52)
		b.pool(x, y, rx*.78, ry*.78, 0x040806, .40)
		return
	}
	b.pool(x+3.5, y+2.5, rx*1.08, ry*1.12, 0x453524, .26)
	b.pool(x+.5, y+.5, rx*.80, ry*.78, 0x33271a, .24)
}

func (b brush) contactShadow(x, y, rx, ry float32) {
	c := b.tone(0x362a1d, 0x060b08)
	a := float32(.29)
	if b.dark {
		a = .46
	}
	b.pool(x+1, y+1, rx, ry, c, a)
}

// 2.5D tabletop/plank slab with lit top face, beveled highlight, and darker front thickness.
func (b brush) slab(x, y, w, topH, frontH, r float32, topLight, topDark, front uint32) {
	b.box(x, y+topH-r, w, frontH+r, r, front)
	b.fade(x, y, w, topH, r, topLight, topDark)
	b.lineAlpha(x+r, y+.8, x+w-r, y+.8, 1.1, 0xfffbf0, b.toneAlpha(.48, .15))
	b.lineAlpha(x+2, y+topH-.5, x+w-2, y+topH-.5, .8, front, .48)
}

func (b brush) toneAlpha(day, night float32) float32 {
	if b.dark {
		return night
	}
	return day
}

func (b brush) cup(x, y, s float32, c uint32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.contactShadow(.8, .8, 6.4, 2.0)
	b.SetStrokeColor(core.RGB(mixRGB(c, 0x3a3228, .24))).SetLineWidth(1.6).BeginPath().Arc(4.2, -4.4, 2.2, -math.Pi/2, math.Pi/2, false).Stroke()
	b.fadeH(-4.2, -8.2, 8.4, 8.6, 2.2, mixRGB(c, 0xffffff, .16), mixRGB(c, 0x4b4034, .20))
	b.oval(0, -7.9, 4.1, 1.4, mixRGB(c, 0xfffcf5, .45))
	b.oval(0, -7.8, 3.1, .95, b.tone(0x5b4231, 0x422d20))
	b.Restore()
}

func (b brush) steam(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	a := b.toneAlpha(.40, .26)
	b.SetStrokeColor(core.RGBA(0xfaf7ee, a)).SetLineWidth(1.1)
	b.BeginPath().MoveTo(-2, 0).QuadTo(-3.8, -3.5, -1.4, -7.5).Stroke()
	b.BeginPath().MoveTo(1.8, -1).QuadTo(3.6, -4.5, 1.4, -8.2).Stroke()
	b.Restore()
}

// museColor preserves the cheerful, vibrant mascot colors with only minimal atmospheric harmony so characters never look pale or ghostly.
func (b brush) museColor(idx int) uint32 {
	raw := at(faceTints, idx) & 0xffffff
	if b.dark {
		return mixRGB(raw, 0x26322b, .09)
	}
	return mixRGB(raw, 0xfff8e6, .04)
}

// head draws a lively, charming, mascot-coherent Muse head with crisp warm-forest outlines and soft 3D form light.
func (b brush) head(l Look, width float32, lookDir float32) {
	baseHex := b.museColor(l.Color)
	current := core.RGB(baseHex)
	softInk := b.softInkColor()
	b.Save().Scale(width/38, width/38)
	// Top accessory with crisp warm-forest outline.
	drawSoftShapes(b.Drawing, at(faceTops, l.Top), 0, 0, 38, 34, current, softInk, .78, b.dark)
	// Speech-bubble head silhouette with balanced warm-forest outline (~1.55px effective).
	drawSoftShapes(b.Drawing, faceBody, 0, 0, 38, 34, current, softInk, .74, b.dark)
	// Soft 3D form light & warm chin shade clipped inside the head silhouette.
	b.Save().Scale(38.0/34, 38.0/34).ClipPath(faceBody[0].Path, core.NonZero)
	b.pool(11.5, 13, 14, 10, 0xfffef4, b.toneAlpha(.30, .18))
	b.pool(21.5, 29.5, 16, 9, b.tone(0x6b4d35, 0x101915), b.toneAlpha(.20, .28))
	b.Restore()
	// Cheerful specular gloss matching Mascot Mosi's charm.
	b.lineAlpha(10.2, 17.0, 13.0, 14.6, 1.7, 0xfffef8, b.toneAlpha(.75, .42))
	b.ovalAlpha(15.5, 13.6, .85, .75, 0xfffef8, b.toneAlpha(.72, .38))
	// Expressive eyes shifted very subtly toward table center.
	b.Save().Translate(lookDir*.95, 0)
	drawSoftShapes(b.Drawing, at(faceEyes, l.Eyes), 0, 0, 38, 34, current, softInk, .84, b.dark)
	// Warm rosy blush & cheerful smile.
	b.ovalAlpha(10.4, 26.6, 2.5, 1.3, 0xed7452, b.toneAlpha(.48, .36))
	b.ovalAlpha(28.0, 26.6, 2.5, 1.3, 0xed7452, b.toneAlpha(.48, .36))
	b.SetStrokeColor(softInk).SetLineWidth(1.35).BeginPath().MoveTo(17.4, 25.8).QuadTo(19.2, 27.8, 21.0, 25.8).Stroke()
	b.Restore()
	b.Restore()
}

// body draws a plump, expressive seated body with cozy proportions, tucked paws, and organic curved arms.
func (b brush) body(x, y, s float32, l Look, id string, seatIdx, totalSeats int) {
	b.Save().Translate(x, y).Scale(s, s)
	c := b.museColor(l.Color)
	shade := mixRGB(c, b.tone(0x5a4430, 0x101814), .24)
	belly := mixRGB(c, 0xfff8e8, .58)
	if b.dark {
		belly = mixRGB(c, 0xdfd7c3, .38)
	}
	softInk := b.softInkColor()
	inkHex := uint32(0x26342d)
	if b.dark {
		inkHex = 0x19231e
	}

	b.contactShadow(0, 6.8, 15.2, 4.8)

	// Seated tucked feet/paws resting solidly on the seat.
	for _, side := range []float32{-1, 1} {
		fx := side * 6.4
		fy := float32(6.4)
		if id == "chat" {
			fx = side * 7.8
			fy = 5.4
		} else if id == "general" || id == "help" {
			fy = 7.4
		}
		b.oval(fx, fy+.4, 4.3, 3.0, inkHex)
		b.oval(fx, fy, 3.2, 2.0, shade)
		b.oval(fx-.35*side, fy-.5, 2.2, 1.2, c)
	}

	// Plump pear-shaped torso with cozy proportions and balanced warm-forest outline.
	b.SetFillColor(core.RGB(c)).SetStrokeColor(softInk).SetLineWidth(1.5)
	b.BeginPath().
		MoveTo(-8.6, -13.2).
		CubicTo(-11.8, -7.0, -12.4, 2.0, -8.4, 6.2).
		QuadTo(0, 8.4, 8.4, 6.2).
		CubicTo(12.4, 2.0, 11.8, -7.0, 8.6, -13.2).
		QuadTo(0, -15.6, -8.6, -13.2).
		ClosePath().Fill().Stroke()

	// Soft cream belly & subtle 3D rim light/shade.
	b.oval(0, -2.5, 6.4, 6.6, belly)
	b.pool(-3.8, -9.0, 7.0, 5.2, 0xfffef6, b.toneAlpha(.28, .14))
	b.pool(5.2, 3.0, 8.0, 5.2, b.tone(0x5a4430, 0x0e1612), b.toneAlpha(.16, .24))
	b.ovalAlpha(0, -12.8, 6.6, 2.2, b.tone(0x473626, 0x0c130f), .24)

	holdingBook := id == "skills" || id == "news"
	holdingLaptop := id == "tech"
	holdingCup := !holdingBook && !holdingLaptop && (id == "general" || (l.Top+seatIdx)%2 == 0)

	drawCurvedArm := func(side, endX, endY, ctrlX, ctrlY float32) {
		sx, sy := side*9.4, float32(-8.2)
		b.SetStrokeColor(softInk).SetLineWidth(6.2).BeginPath().MoveTo(sx, sy).QuadTo(ctrlX, ctrlY, endX, endY).Stroke()
		b.SetStrokeColor(core.RGB(c)).SetLineWidth(3.6).BeginPath().MoveTo(sx, sy).QuadTo(ctrlX, ctrlY, endX, endY).Stroke()
	}

	if holdingBook {
		cover := at([]uint32{0x2f5e4d, 0xa85d46, 0x4b6a7c, 0x917046}, l.Color)
		b.Save().Translate(0, -1.2).Rotate(float32(seatIdx%2)*.07 - .035)
		b.box(-8.8, -4.6, 17.6, 8.0, 1.6, cover)
		b.SetFillColor(core.RGB(b.tone(0xfcf6e8, 0xd8d0bc))).BeginPath().
			MoveTo(-7.6, -3.7).QuadTo(-3.8, -4.8, 0, -3.4).QuadTo(3.8, -4.8, 7.6, -3.7).
			LineTo(7.6, 2.4).QuadTo(3.8, 1.3, 0, 2.6).QuadTo(-3.8, 1.3, -7.6, 2.4).ClosePath().Fill()
		b.lineAlpha(0, -3.4, 0, 2.4, .85, 0x8b7e68, .75)
		b.lineAlpha(-5.5, -1.7, -1.9, -1.7, .75, 0x9c8f7b, .65)
		b.lineAlpha(1.9, -1.7, 5.5, -1.7, .75, 0x9c8f7b, .65)
		b.Restore()
		drawCurvedArm(-1, -7.2, -1.4, -10.8, -4.4)
		drawCurvedArm(1, 7.2, -1.4, 10.8, -4.4)
	} else if holdingLaptop {
		b.box(-8.0, -4.8, 16.0, 7.4, 1.6, b.tone(0x46565e, 0x35434a))
		b.box(-6.8, -3.8, 13.6, 5.0, .9, b.tone(0x223338, 0x1a272b))
		b.line(-4.6, -1.9, 1.6, -1.9, .95, 0x7fd1b0)
		b.line(-4.6, .0, 3.8, .0, .95, 0xe8ba63)
		drawCurvedArm(-1, -6.5, -1.2, -10.4, -4.2)
		drawCurvedArm(1, 6.5, -1.2, 10.4, -4.2)
	} else if holdingCup {
		cupColor := at([]uint32{0xf8f2e4, 0x5c8f7e, 0xebbf5a, 0xcf7a5e}, l.Color+seatIdx)
		b.cup(0, 2.0, .82, cupColor)
		drawCurvedArm(-1, -4.8, -1.6, -10.0, -4.2)
		drawCurvedArm(1, 4.8, -1.6, 10.0, -4.2)
	} else {
		if seatIdx%2 == 0 {
			drawCurvedArm(-1, -6.2, -1.2, -10.6, -4.6)
			drawCurvedArm(1, 8.6, -3.8, 11.8, -6.2)
		} else {
			drawCurvedArm(-1, -8.2, -2.6, -11.2, -5.4)
			drawCurvedArm(1, 6.2, -1.2, 10.6, -4.6)
		}
	}

	b.Restore()
}
