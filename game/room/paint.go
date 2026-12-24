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
			offsetsX := []float32{-1.98, -1.04, -.10, .94, 1.88}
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
			offsetsY := []float32{16, -9, -18, -9, 16}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		} else {
			offsetsX := []float32{-1.08, 0, 1.08}
			offsetsY := []float32{12, -15, 12}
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
			offsetsY := []float32{10, -6, -10, -6, 10}
			x = r.W/2 + offsetsX[i]*r.Step
			y = r.Base + offsetsY[i]
		} else {
			offsetsX := []float32{-1.0, 0, 1.0}
			offsetsY := []float32{7, -8, 7}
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

// museBubbleW returns the CSS-point width of a seated Muse's speech-bubble body (145 SVG units in src/muse.ts).
// Keeps colleagues just slightly smaller than Mascot Mosi behind the bar (~41.6pt) with clean clearance on 5-seat tables.
func (r Room) museBubbleW() float32 {
	return min(r.Step*.80, 36.5*r.scale())
}

// museScale returns CSS points per SVG unit in the 230x190 Muse coordinate space.
func (r Room) museScale() float32 { return r.museBubbleW() / 145.0 }

// museFootY places the character's stubby feet (y=182 in SVG space) onto the seat or floor cushion surface.
func (r Room) museFootY(y float32) float32 {
	if r.ID == "chat" {
		return y + 6.2*r.scale()
	}
	return y + 7.5*r.scale()
}

// museTop returns the top edge (y=0 in SVG space, spark tip at y=1) for a seated Muse at seat y.
func (r Room) museTop(y float32) float32 { return r.museFootY(y) - 182.0*r.museScale() }

// museHitRect returns the clickable link bounds (left, top, width, height) covering the speech-bubble body, top ornament, and legs.
func (r Room) museHitRect(x, y float32) (float32, float32, float32, float32) {
	k := r.museScale()
	return x - 76.5*k, r.museTop(y), 153.0 * k, 186.0 * k
}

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

// Keep the speech bubble comfortably above all characters in the zone, extending just the small tail down to the speaker.
func (r Room) bubbleBase(i int) (float32, float32) {
	_, y := r.Seat(i)
	top := r.museTop(y)
	base := top - 6
	for j := range r.Seats {
		_, other := r.Seat(j)
		base = min(base, r.museTop(other)-3.5)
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

// museColor preserves the exact brand colors in daylight and applies gentle night-room harmony matching Mascot Mosi.
func (b brush) museColor(idx int) uint32 {
	raw := at(faceTints, idx) & 0xffffff
	if b.dark {
		return mixRGB(raw, 0x26322b, .09)
	}
	return raw
}

// seatShadow plants a soft grounded shadow on the seat surface beneath a seated Muse's stubby feet.
func (b brush) seatShadow(x, y, s float32, id string) {
	fy := y + 7.2*s
	if id == "chat" {
		fy = y + 5.8*s
	}
	b.contactShadow(x+1.5*s, fy, 13.5*s, 4.0*s)
}

// drawMuseLayer draws shapes in the 230x190 Muse coordinate space with crisp brand ink and dark-mode harmony.
func (b brush) drawMuseLayer(shapes []Shape, current, inkColor core.Color, strokeScale float32) {
	b.SetLineCap(core.CapRound).SetLineJoin(core.JoinRound)
	for _, s := range shapes {
		moved := s.Matrix != [6]float32{}
		if moved {
			m := s.Matrix
			b.Save().Transform(m[0], m[1], m[2], m[3], m[4], m[5])
		}
		if s.Fill != 0 {
			fill := pick(s.Fill, current)
			if s.Fill == 0xff17251f {
				fill = inkColor
			} else if b.dark && s.Fill != 1 && (s.Fill>>24) == 0xff {
				fill = core.RGB(mixRGB(s.Fill&0xffffff, 0x26322b, .10))
			}
			b.SetFillColor(fill).FillPath(s.Path, core.NonZero)
		}
		if s.Stroke != 0 {
			stroke := pick(s.Stroke, current)
			w := s.Width * strokeScale
			if s.Stroke == 0xff17251f {
				stroke = inkColor
			} else if s.Stroke == 0xb3fffdf5 {
				if b.dark {
					stroke = core.RGBA(0xfffdf5, .48)
				}
				w = s.Width * .92
			}
			b.SetStrokeColor(stroke).SetLineWidth(w).StrokePath(s.Path)
		}
		if moved {
			b.Restore()
		}
	}
}

// museCharacter draws a complete single-bubble Muse colleague in the exact 230x190 visual language of src/muse.ts:
// stubby bottom legs, top emblem (spark / antenna / sprout / thinking dots), wide speech-bubble body with clear
// bottom-left tail and milk-white highlight arc, cursor-proportioned eyes, ember blush, small smile, and short
// Muse-style stubby arms holding board-appropriate props without blocking the face or tail.
func (b brush) museCharacter(l Look, scale, originX, originY float32, boardID string, seatIdx int, lookDir float32) {
	bodyHex := b.museColor(l.Color)
	current := core.RGB(bodyHex)
	inkColor := core.RGB(0x17251f)
	if b.dark {
		inkColor = core.RGB(0x131d18)
	}
	strokeScale := float32(.84)

	b.Save().Translate(-originX*scale, -originY*scale).Scale(scale, scale).SetLineCap(core.CapRound).SetLineJoin(core.JoinRound)

	// 1. Short stubby legs at bottom of bubble (behind the shell outline).
	b.drawMuseLayer(museLegs, current, inkColor, strokeScale)

	// 2. Top ornament behind the bubble crown so stems tuck cleanly into the outline.
	b.drawMuseLayer(at(museTops, l.Top), current, inkColor, strokeScale)

	// 3. Single flat speech-bubble body with clear bottom-left tail + milk-white upper-left highlight arc.
	b.drawMuseLayer(museShell, current, inkColor, strokeScale)

	// 4. Face (ember blush, official Muse eyes, small smile) with subtle gaze shift toward table center.
	b.Save().Translate(lookDir*1.8, 0)
	b.drawMuseLayer(museBlush, current, inkColor, strokeScale)
	b.drawMuseLayer(at(museEyes, l.Eyes), current, inkColor, strokeScale)
	b.drawMuseLayer(museMouth, current, inkColor, strokeScale)
	b.Restore()

	// Helper for Muse's double-stroked short rounded arm (thick ink outline + inner body color).
	museLimb := func(x0, y0, cx, cy, x1, y1 float32) {
		b.SetStrokeColor(inkColor).SetLineWidth(18.5 * strokeScale).BeginPath().MoveTo(x0, y0).QuadTo(cx, cy, x1, y1).Stroke()
		b.SetStrokeColor(current).SetLineWidth(8.5 * strokeScale).BeginPath().MoveTo(x0, y0).QuadTo(cx, cy, x1, y1).Stroke()
	}

	// 5. Board-specific prop & short Muse-style arm(s) tucked at lower-front-right (never covering face or bottom-left tail).
	holdingBook := boardID == "skills" || boardID == "news"
	holdingLaptop := boardID == "tech"
	pose := (l.Color + l.Eyes + seatIdx) % 3
	holdingCup := !holdingBook && !holdingLaptop && (boardID == "general" || pose == 0)

	switch {
	case holdingLaptop:
		b.Save().Translate(16, 37).Scale(.76, .76)
		b.drawMuseLayer(museLaptop, current, inkColor, strokeScale)
		b.Restore()
		museLimb(106, 152, 114, 162, 124, 164)

	case holdingBook:
		cover := at([]uint32{0x0f5b45, 0xf2602b, 0x3b6978, 0xc7892e}, l.Color)
		if b.dark {
			cover = mixRGB(cover, 0x26322b, .14)
		}
		page := b.tone(0xfffdf5, 0xe3dfd2)
		lineC := b.tone(0x52645a, 0x45544c)
		b.Save().Translate(132, 154).Rotate(float32(seatIdx%2)*.05 - .025)
		// Compact flat ink-outlined open book so both stubby feet and right blush stay clearly visible.
		b.SetFillColor(core.RGB(cover)).SetStrokeColor(inkColor).SetLineWidth(5 * strokeScale).
			BeginPath().RoundRect(-29, -13, 58, 26, 5).Fill().Stroke()
		b.SetFillColor(core.RGB(page)).SetStrokeColor(inkColor).SetLineWidth(3.5 * strokeScale).
			BeginPath().MoveTo(-25, -10).QuadTo(-12, -14, 0, -9).QuadTo(12, -14, 25, -10).
			LineTo(25, 9).QuadTo(12, 5, 0, 10).QuadTo(-12, 5, -25, 9).ClosePath().Fill().Stroke()
		b.SetStrokeColor(inkColor).SetLineWidth(3.2 * strokeScale).BeginPath().MoveTo(0, -9).LineTo(0, 10).Stroke()
		b.SetStrokeColor(core.RGB(lineC)).SetLineWidth(3.0 * strokeScale)
		b.BeginPath().MoveTo(-18, -3.5).LineTo(-5.5, -3.5).MoveTo(-18, 3).LineTo(-7.5, 3).Stroke()
		b.BeginPath().MoveTo(5.5, -3.5).LineTo(18, -3.5).MoveTo(7.5, 3).LineTo(17, 3).Stroke()
		b.Restore()
		museLimb(93, 149, 97, 157, 104, 155)
		museLimb(169, 148, 166, 156, 159, 155)

	case holdingCup:
		b.Save().Translate(146, 134).Scale(.72, .72)
		b.drawMuseLayer(museMug, current, inkColor, strokeScale)
		b.Restore()
		museLimb(137, 152, 145, 160, 153, 153)

	default:
		if pose == 1 {
			// Compact Muse-style waving arm with clean clearance from right-side neighbors.
			museLimb(162, 118, 174, 110, 176, 90)
		} else {
			// Relaxed short stubby arm resting gently along the lower-right side.
			museLimb(160, 136, 168, 145, 164, 154)
		}
	}

	b.Restore()
}
