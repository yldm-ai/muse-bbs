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

// scale returns the character & furniture local scale factor.
func (r Room) scale() float32 {
	base := min(1.12, r.Step/39)
	return base * r.Depth
}

// museBubbleW returns the CSS-point torso width of a seated plush Muse (100 units wide in local character space).
func (r Room) museBubbleW() float32 {
	return min(r.Step*.80, 36.5*r.scale())
}

// museScale returns CSS points per local character unit (torso width = 100, full height = 132).
func (r Room) museScale() float32 { return r.museBubbleW() / 100.0 }

// museFootY places the character's stubby plush feet (y=132 in local space) onto the seat or floor cushion.
func (r Room) museFootY(y float32) float32 {
	if r.ID == "chat" {
		return y + 6.2*r.scale()
	}
	return y + 7.5*r.scale()
}

// museTop returns the top crown edge (y=0 in local space) for a seated Muse at seat y.
func (r Room) museTop(y float32) float32 { return r.museFootY(y) - 132.0*r.museScale() }

// museHitRect returns the clickable link bounds (left, top, width, height) covering the plush character.
func (r Room) museHitRect(x, y float32) (float32, float32, float32, float32) {
	k := r.museScale()
	return x - 54.0*k, r.museTop(y), 108.0 * k, 134.0 * k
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

// furColor picks one of the 8 warm cream-family plush shades with gentle evening warmth in dark mode.
func (b brush) furColor(idx int) uint32 {
	raw := at(furShades, idx) & 0xffffff
	if b.dark {
		return mixRGB(raw, 0x261f18, .12)
	}
	return raw
}

// seatShadow plants a soft grounded shadow on the seat surface beneath a seated Muse's stubby plush feet.
func (b brush) seatShadow(x, y, s float32, id string) {
	fy := y + 7.2*s
	if id == "chat" {
		fy = y + 5.8*s
	}
	b.contactShadow(x+1.5*s, fy, 13.5*s, 4.0*s)
}

type plushPose int

const (
	poseRest plushPose = iota
	poseWave
	poseCup
	poseBook
	poseLaptop
	poseCushion
	poseSnack
	posePlant
)

// plushUnifiedPath traces ONE completely seamless one-piece plush hooded suit silhouette:
// broad soft dome hood -> seamless shoulder into right arm (resting, reaching, tucked-in holding, or waving up) ->
// right plump belly -> right stubby plush leg -> bottom curve -> left stubby plush leg ->
// left plump belly -> seamless left plush arm -> hood.
func plushUnifiedPath(d *core.Drawing, pose plushPose) {
	frontHold := pose == poseBook || pose == poseCushion || pose == poseLaptop
	d.BeginPath().MoveTo(0, 1)
	// Right half of broad cozy marshmallow hood dome down to shoulder.
	d.CubicTo(28, 1, 43, 14, 44, 41)
	switch {
	case pose == poseWave:
		// Seamless shoulder sweeping out and UP into a broad, plump waving plush arm (Ref 2 silhouette).
		d.CubicTo(44.5, 51, 47.5, 51.5, 49.5, 41).
			CubicTo(51, 28, 54, 14.5, 64.5, 13.5).
			CubicTo(74.5, 12.5, 79, 22, 76, 36).
			CubicTo(72.5, 53, 62, 68, 48.5, 76).
			CubicTo(51, 86, 51.5, 96, 48.5, 106)
	case pose == poseCup:
		// Seamless right arm reaching gently outward-down to cradle tea cup low at side.
		d.CubicTo(45, 53, 55, 62, 62, 75).
			CubicTo(66, 83, 64, 92, 57.5, 93.5).
			CubicTo(52, 94.5, 48.5, 89, 47, 84).
			CubicTo(49.5, 93, 49.5, 101, 47.5, 108)
	case frontHold:
		// Cozy tucked-in rounded elbows hugging a front-held prop (book/cushion/laptop) — no extra hanging arms.
		d.CubicTo(46, 55, 54, 69, 54.5, 86).
			CubicTo(55, 97, 50, 106, 45, 111)
	default:
		// Seamless plush resting right arm curving softly down and outward (Ref 1 / Ref 2 silhouette).
		d.CubicTo(45.5, 53, 58, 66, 65.5, 86).
			CubicTo(68.5, 95, 66, 105, 59, 107).
			CubicTo(53.5, 108.5, 49, 102, 47.5, 95).
			CubicTo(48, 101, 47, 106, 45, 111)
	}
	// Right lower belly rounding smoothly into chunky right stubby leg -> soft bottom -> left stubby leg.
	d.CubicTo(42.5, 117, 38, 120, 34.5, 121.5).
		LineTo(32.5, 128.5).
		CubicTo(31.8, 131.5, 27.5, 132.5, 20, 132.5).
		CubicTo(12.5, 132.5, 9, 130.5, 8.5, 127.5).
		LineTo(7, 121.5).
		CubicTo(3, 122, -3, 122, -7, 121.5).
		LineTo(-8.5, 127.5).
		CubicTo(-9, 130.5, -12.5, 132.5, -20, 132.5).
		CubicTo(-27.5, 132.5, -31.8, 131.5, -32.5, 128.5).
		LineTo(-34.5, 121.5).
		CubicTo(-38, 120, -42.5, 117, -45, 111)
	// Left arm contour matching pose.
	if frontHold {
		d.CubicTo(-50, 106, -55, 97, -54.5, 86).
			CubicTo(-54, 69, -46, 55, -44, 41)
	} else {
		d.CubicTo(-47, 106, -48, 101, -47.5, 95).
			CubicTo(-49, 102, -53.5, 108.5, -59, 107).
			CubicTo(-66, 105, -68.5, 95, -65.5, 86).
			CubicTo(-58, 66, -45.5, 53, -44, 41)
	}
	d.CubicTo(-43, 14, -28, 1, 0, 1).ClosePath()
}

// plushFacePath traces the wide pillowy cushion-oval face opening inset inside the thick plush hood.
func plushFacePath(d *core.Drawing, cx, cy, rx, ry float32) {
	kx := rx * .76
	ky := ry * .76
	d.BeginPath().
		MoveTo(cx, cy-ry).
		CubicTo(cx+kx, cy-ry, cx+rx, cy-ky, cx+rx, cy).
		CubicTo(cx+rx, cy+ky, cx+kx, cy+ry, cx, cy+ry).
		CubicTo(cx-kx, cy+ry, cx-rx, cy+ky, cx-rx, cy).
		CubicTo(cx-rx, cy-ky, cx-kx, cy-ry, cx, cy-ry).
		ClosePath()
}

// plushMuse draws a cream-plush one-piece hooded Muse character in local coordinates:
// x centered at 0 (torso -50..+50), hood top at y=0, stubby plush feet soles at y=132.
func (b brush) plushMuse(l Look, scale, originX, originY float32, boardID string, seatIdx int, lookDir float32, isMascot bool) {
	furHex := b.furColor(l.Color)
	if isMascot {
		furHex = b.furColor(0)
	}
	furHi := mixRGB(furHex, 0xfffcf5, .36)
	furMid := furHex
	furShade := mixRGB(furHex, 0x7c654c, .32)
	furDeep := mixRGB(furHex, 0x54422f, .50)
	furRim := mixRGB(furHex, 0x78624a, .46)
	furTuftLight := mixRGB(furHex, 0xfffbf2, .45)

	// Balanced expressions: ~60% calm Ref 1 dot-eyes + gentle arc smile, ~40% cheerful Ref 2 arc-eyes + laugh/smile.
	hash := l.Color*7 + l.Eyes*3 + l.Top*5 + seatIdx
	arcEyes := (l.Eyes%3 == 1)
	laughMouth := arcEyes && (l.Top%2 == 0)
	gentleMouth := !laughMouth && (l.Top == 2)
	blushAlpha := float32(.40) + float32((l.Color+l.Top)%3)*.06

	// Choose pose and one compact low/side prop (never on head).
	pose := poseRest
	if isMascot {
		arcEyes = true
		laughMouth = true
		blushAlpha = .46
		pose = poseWave
	} else {
		switch boardID {
		case "tech":
			if hash%3 == 0 {
				pose = poseCup
			} else {
				pose = poseLaptop
			}
		case "skills":
			switch hash % 4 {
			case 0, 1:
				pose = poseBook
			case 2:
				pose = poseCup
			default:
				pose = poseWave
			}
		case "news":
			if hash%2 == 0 {
				pose = poseBook
			} else {
				pose = poseCup
			}
		case "general":
			switch hash % 5 {
			case 0, 1:
				pose = poseCup
			case 2:
				pose = poseWave
			default:
				pose = poseRest
			}
		case "roast":
			switch hash % 4 {
			case 0:
				pose = poseCushion
			case 1:
				pose = poseWave
			case 2:
				pose = poseSnack
			default:
				pose = poseCup
			}
		case "help":
			switch hash % 4 {
			case 0, 1:
				pose = poseCup
			case 2:
				pose = poseBook
			default:
				pose = poseWave
			}
		case "owner-watch":
			switch hash % 3 {
			case 0:
				pose = poseCup
			case 1:
				pose = posePlant
			default:
				pose = poseRest
			}
		case "chat":
			switch hash % 4 {
			case 0:
				pose = poseCushion
			case 1:
				pose = poseSnack
			case 2:
				pose = posePlant
			default:
				pose = poseWave
			}
		}
	}
	if pose == poseWave && !isMascot {
		arcEyes = true
		laughMouth = true
	}

	b.Save().Translate(-originX*scale, -originY*scale).Scale(scale, scale).SetLineCap(core.CapRound).SetLineJoin(core.JoinRound)

	// 1. Unified seamless one-piece plush hooded suit (hood + arms + plump pear torso + stubby legs).
	b.Save()
	plushUnifiedPath(b.Drawing, pose)
	b.SetFillGradient(core.CanvasRadial(-4, 20, 4, 0, 62, 98,
		core.GradientStop{Offset: 0, Color: core.RGB(furHi)},
		core.GradientStop{Offset: .46, Color: core.RGB(furMid)},
		core.GradientStop{Offset: .80, Color: core.RGB(furShade)},
		core.GradientStop{Offset: 1, Color: core.RGB(furDeep)})).Fill()

	// Clip inside unified suit for soft 3D plush volume, armpit folds, and fine velvety fur texture.
	b.Save()
	plushUnifiedPath(b.Drawing, pose)
	b.Clip()

	// Warm soft light bloom on top of hood crown, upper waving arm, and plump front belly.
	b.pool(-2, 10, 32, 12, furHi, .62)
	b.pool(-2, 86, 30, 24, furHi, .40)
	if pose == poseWave {
		b.pool(62, 24, 14, 12, furHi, .52)
	}

	// Soft 3D edge-turn shadow around outer contour + bottom belly & leg-sole depth.
	plushUnifiedPath(b.Drawing, pose)
	b.SetStrokeColor(core.RGBA(furShade, .42)).SetLineWidth(9.0).Stroke()
	b.pool(0, 127, 44, 14, furDeep, .32)
	b.pool(0, 122, 9, 8, furDeep, .30)

	// Soft plush armpit crease shadows separating the plump belly from the arms naturally (NO harsh outline!).
	frontHold := pose == poseBook || pose == poseCushion || pose == poseLaptop
	if !frontHold {
		b.SetStrokeColor(core.RGBA(furDeep, .26)).SetLineWidth(4.0)
		b.BeginPath().MoveTo(-47, 94).QuadTo(-43, 81, -39, 69).Stroke()
		b.SetStrokeColor(core.RGBA(furDeep, .14)).SetLineWidth(8.0)
		b.BeginPath().MoveTo(-48, 94).QuadTo(-44, 81, -40, 70).Stroke()
		if pose == poseWave {
			b.SetStrokeColor(core.RGBA(furDeep, .22)).SetLineWidth(3.6)
			b.BeginPath().MoveTo(48, 74).QuadTo(44, 65, 45, 53).Stroke()
			b.SetStrokeColor(core.RGBA(furDeep, .12)).SetLineWidth(7.0)
			b.BeginPath().MoveTo(49, 74).QuadTo(45, 65, 46, 54).Stroke()
		} else {
			b.SetStrokeColor(core.RGBA(furDeep, .26)).SetLineWidth(4.0)
			b.BeginPath().MoveTo(47, 94).QuadTo(43, 81, 39, 69).Stroke()
			b.SetStrokeColor(core.RGBA(furDeep, .14)).SetLineWidth(8.0)
			b.BeginPath().MoveTo(48, 94).QuadTo(44, 81, 40, 70).Stroke()
		}
	}

	// Soft belly-to-leg fold shading.
	b.SetStrokeColor(core.RGBA(furDeep, .16)).SetLineWidth(3.5)
	b.BeginPath().MoveTo(-33, 118).QuadTo(-20, 122, -8, 121).Stroke()
	b.BeginPath().MoveTo(8, 121).QuadTo(20, 122, 33, 118).Stroke()

	// Ultra-fine velvety short-pile plush fur grain (short delicate low-contrast ticks following body curvature).
	lightNap := [][4]float32{
		{-16, 6, -12, 5.2}, {-3, 4.8, 3, 4.8}, {12, 5.2, 16, 6},
		{-36, 22, -34.5, 19}, {34.5, 19, 36, 22},
		{-38, 48, -39, 51.5}, {38, 48, 39, 51.5},
		{-24, 68, -25, 71.5}, {-12, 66, -12.5, 69.5}, {0, 65.5, 0, 69}, {12, 66, 12.5, 69.5}, {24, 68, 25, 71.5},
		{-33, 81, -34, 84.5}, {-19, 79, -19.5, 82.5}, {-6, 78, -6, 81.5}, {6, 78, 6, 81.5}, {19, 79, 19.5, 82.5}, {33, 81, 34, 84.5},
		{-28, 94, -28.5, 97.5}, {-14, 93, -14, 96.5}, {0, 92, 0, 95.5}, {14, 93, 14, 96.5}, {28, 94, 28.5, 97.5},
		{-21, 107, -21, 110.5}, {-7, 106, -7, 109.5}, {7, 106, 7, 109.5}, {21, 107, 21, 110.5},
		{-55, 84, -56.5, 87.5}, {55, 84, 56.5, 87.5},
	}
	b.SetStrokeColor(core.RGBA(furTuftLight, .28)).SetLineWidth(1.05)
	for _, st := range lightNap {
		b.BeginPath().MoveTo(st[0], st[1]).LineTo(st[2], st[3]).Stroke()
	}
	darkNap := [][4]float32{
		{-26, 11, -23, 9.5}, {23, 9.5, 26, 11},
		{-39, 34, -40, 37.5}, {39, 34, 40, 37.5},
		{-29, 60, -30, 63.5}, {29, 60, 30, 63.5},
		{-16, 74, -16.5, 77.5}, {16, 74, 16.5, 77.5},
		{-38, 89, -39, 92.5}, {38, 89, 39, 92.5},
		{-23, 88, -23.5, 91.5}, {23, 88, 23.5, 91.5},
		{-9, 101, -9, 104.5}, {9, 101, 9, 104.5},
		{-33, 109, -31.5, 112}, {33, 109, 31.5, 112},
		{-19, 123, -19, 126.5}, {19, 123, 19, 126.5},
	}
	b.SetStrokeColor(core.RGBA(furDeep, .16)).SetLineWidth(1.0)
	for _, st := range darkNap {
		b.BeginPath().MoveTo(st[0], st[1]).LineTo(st[2], st[3]).Stroke()
	}
	b.Restore() // end unified suit clip

	// Soft warm plush silhouette contour (never harsh black, never spiky).
	plushUnifiedPath(b.Drawing, pose)
	b.SetStrokeColor(core.RGBA(furRim, .42)).SetLineWidth(1.2).Stroke()
	b.Restore()

	// 2. Thick plush hood rim & recessed pale warm-cream wide oval face (upper third, ~60% of body width).
	const (
		faceCX = float32(0)
		faceCY = float32(37.5)
		faceRX = float32(30.4)
		faceRY = float32(22.6)
	)
	// Soft raised-hood crown sheen right above face opening.
	b.SetStrokeColor(core.RGBA(furHi, .44)).SetLineWidth(3.4)
	b.BeginPath().MoveTo(-26, 17).QuadTo(0, 9.2, 26, 17).Stroke()

	// Soft recessed hood pocket shadow framing the face opening.
	plushFacePath(b.Drawing, faceCX, faceCY-.2, faceRX+2.4, faceRY+2.2)
	b.SetFillColor(core.RGBA(furDeep, .26)).Fill()

	// Smooth pale cream face oval with seamless soft recessed hood shading (ZERO hard forehead line!).
	b.Save()
	plushFacePath(b.Drawing, faceCX, faceCY, faceRX, faceRY)
	faceHi := b.tone(0xfff6e7, 0xf2e3ce)
	faceMid := b.tone(0xfbe8d0, 0xe8d3b8)
	faceEdge := b.tone(0xe4c7a9, 0xc7ab8e)
	b.SetFillGradient(core.CanvasRadial(faceCX+5, faceCY-4, 2, faceCX, faceCY, faceRX*1.15,
		core.GradientStop{Offset: 0, Color: core.RGB(faceHi)},
		core.GradientStop{Offset: .62, Color: core.RGB(faceMid)},
		core.GradientStop{Offset: 1, Color: core.RGB(faceEdge)})).Fill()

	// Clip inside face oval for soft upper-rim hood depth + diffuse blush + eyes + mouth.
	b.Save()
	plushFacePath(b.Drawing, faceCX, faceCY, faceRX, faceRY)
	b.Clip()

	// Smooth graduated hood-cast shadow right under the top hood lip (fades seamlessly, no stripe!).
	b.SetFillGradient(core.CanvasLinear(faceCX, faceCY-faceRY, faceCX, faceCY-faceRY+11,
		core.GradientStop{Offset: 0, Color: core.RGBA(0x76593e, .28)},
		core.GradientStop{Offset: .55, Color: core.RGBA(0x76593e, .09)},
		core.GradientStop{Offset: 1, Color: core.RGBA(0x76593e, 0)})).
		FillRect(faceCX-faceRX-2, faceCY-faceRY-2, faceRX*2+4, 14)

	// 3. Face expression (subtle gaze shift toward table center).
	gx := lookDir * 1.4
	// Soft diffuse rosy-peach cheek blush fading smoothly to zero.
	b.pool(faceCX-19.2+gx, faceCY+7.6, 10.6, 7.4, 0xeb8d86, blushAlpha)
	b.pool(faceCX+19.2+gx, faceCY+7.6, 10.6, 7.4, 0xeb8d86, blushAlpha)

	eyeColor := core.RGB(0x16110e)
	if arcEyes {
		// Compact, cheerful upward arc eyes (∩ shape) matching waving reference.
		b.SetStrokeColor(eyeColor).SetLineWidth(2.35)
		b.BeginPath().MoveTo(faceCX-18.8+gx, faceCY+1.6).QuadTo(faceCX-14.5+gx, faceCY-3.4, faceCX-10.2+gx, faceCY+1.1).Stroke()
		b.BeginPath().MoveTo(faceCX+10.2+gx, faceCY+1.1).QuadTo(faceCX+14.5+gx, faceCY-3.4, faceCX+18.8+gx, faceCY+1.6).Stroke()
	} else {
		// Solid black round dot eyes with tiny crisp specular highlight matching front reference.
		for _, sx := range []float32{-15.2, 15.2} {
			ex, ey := faceCX+sx+gx, faceCY+.6
			b.dot(ex, ey, 3.85, 0x130e0c)
			b.ovalAlpha(ex+1.05, ey-1.1, .95, .95, 0xffffff, .86)
		}
	}

	// Mouth: delicate arc smile OR compact friendly laughing mouth (dark red-brown interior + soft coral tongue).
	if laughMouth {
		mx, my := faceCX+gx, faceCY+5.2
		b.BeginPath().
			MoveTo(mx-6.2, my).
			QuadTo(mx, my+1.1, mx+6.2, my).
			CubicTo(mx+5.8, my+6.2, mx+3.3, my+8.6, mx, my+8.6).
			CubicTo(mx-3.3, my+8.6, mx-5.8, my+6.2, mx-6.2, my).
			ClosePath()
		b.SetFillColor(core.RGB(0x52211d)).Fill()
		b.SetStrokeColor(core.RGB(0x281210)).SetLineWidth(1.15).Stroke()
		b.BeginPath().
			MoveTo(mx-3.5, my+5.7).
			QuadTo(mx, my+3.3, mx+3.5, my+5.7).
			CubicTo(mx+2.4, my+7.5, mx+1.3, my+8.1, mx, my+8.1).
			CubicTo(mx-1.3, my+8.1, mx-2.4, my+7.5, mx-3.5, my+5.7).
			ClosePath()
		b.SetFillColor(core.RGB(0xe28075)).Fill()
	} else if gentleMouth {
		b.SetStrokeColor(eyeColor).SetLineWidth(2.05)
		b.BeginPath().MoveTo(faceCX-3.6+gx, faceCY+6.6).QuadTo(faceCX+gx, faceCY+9.1, faceCX+3.6+gx, faceCY+6.6).Stroke()
	} else {
		b.SetStrokeColor(eyeColor).SetLineWidth(2.15)
		b.BeginPath().MoveTo(faceCX-4.5+gx, faceCY+6.0).QuadTo(faceCX+gx, faceCY+10.2, faceCX+4.5+gx, faceCY+6.0).Stroke()
	}
	b.Restore() // end face clip

	// Soft inner hood rim border + delicate tiny plush nap ticks softening the hood-to-face edge.
	plushFacePath(b.Drawing, faceCX, faceCY, faceRX, faceRY)
	b.SetStrokeColor(core.RGBA(furRim, .45)).SetLineWidth(1.15).Stroke()
	b.SetStrokeColor(core.RGBA(furMid, .72)).SetLineWidth(1.4)
	for _, pt := range [][4]float32{
		{-14, 15.8, -13, 17.2}, {0, 14.8, 0, 16.3}, {14, 15.8, 13, 17.2},
		{-29.5, 31, -28.2, 31.8}, {29.5, 31, 28.2, 31.8},
		{-29.2, 44, -27.8, 43.2}, {29.2, 44, 27.8, 43.2},
		{-12, 59.5, -11.2, 58.2}, {12, 59.5, 11.2, 58.2},
	} {
		b.BeginPath().MoveTo(pt[0], pt[1]).LineTo(pt[2], pt[3]).Stroke()
	}
	b.Restore()

	// 4. Optional compact prop held low at belly/side (never on head, never blocking face).
	drawHugArm := func(sign, tipX, tipY float32) {
		b.Save()
		b.BeginPath().
			MoveTo(sign*48, 74).
			CubicTo(sign*46, 86, tipX+sign*9, tipY-5, tipX, tipY-4.5).
			CubicTo(tipX-sign*8, tipY-3.5, tipX-sign*8, tipY+6, tipX+sign*1, tipY+6.5).
			CubicTo(tipX+sign*14, tipY+7, sign*48, 100, sign*51, 88).
			ClosePath()
		b.SetFillGradient(core.CanvasLinear(sign*48, 76, tipX, tipY+5,
			core.GradientStop{Offset: 0, Color: core.RGB(furMid)},
			core.GradientStop{Offset: 1, Color: core.RGB(furHi)})).Fill()
		b.SetStrokeColor(core.RGBA(furRim, .45)).SetLineWidth(1.2).Stroke()
		b.Restore()
	}
	switch pose {
	case poseCup:
		b.plushPropCup(54, 98)
	case poseBook:
		b.plushPropBook(0, 96, l.Color)
		drawHugArm(-1, -21, 96)
		drawHugArm(1, 21, 96)
	case poseLaptop:
		b.plushPropLaptop(10, 100)
		drawHugArm(-1, -13, 102)
		drawHugArm(1, 29, 102)
	case poseCushion:
		b.plushPropCushion(0, 96, l.Color)
		drawHugArm(-1, -20, 96)
		drawHugArm(1, 20, 96)
	case poseSnack:
		b.plushPropSnack(51, 108)
	case posePlant:
		b.plushPropPlant(52, 123)
	}

	b.Restore()
}

func (b brush) plushPropCup(x, y float32) {
	b.Save().Translate(x, y)
	c := b.tone(0xfbf6ec, 0xd8d0c0)
	rim := b.tone(0x9a8874, 0x6c6052)
	b.SetStrokeColor(core.RGB(rim)).SetLineWidth(2.6).BeginPath().Arc(10.5, -9, 5.2, -math.Pi/2, math.Pi/2, false).Stroke()
	b.fadeH(-10, -18, 20, 20, 4.5, mixRGB(c, 0xffffff, .22), mixRGB(c, 0x7c6c5a, .20))
	b.strokeBox(-10, -18, 20, 20, 4.5, 1.4, rim)
	b.oval(0, -17, 9.2, 2.8, mixRGB(c, 0xfffdf5, .40))
	b.oval(0, -16.8, 7.0, 2.0, b.tone(0x785237, 0x523825))
	b.SetStrokeColor(core.RGBA(0xfaf6ec, b.toneAlpha(.52, .32))).SetLineWidth(1.5)
	b.BeginPath().MoveTo(-3, -23).QuadTo(-6, -28, -2, -33).Stroke()
	b.BeginPath().MoveTo(4, -24).QuadTo(7, -29, 3, -34).Stroke()
	b.Restore()
}

func (b brush) plushPropBook(x, y float32, colorIdx int) {
	cover := at([]uint32{0x2e6452, 0xb86a4d, 0x456b7a, 0xb88940}, colorIdx)
	if b.dark {
		cover = mixRGB(cover, 0x1e2621, .20)
	}
	page := b.tone(0xfcf8ee, 0xdcd5c5)
	inkLine := b.tone(0x7e7262, 0x5e5548)
	b.Save().Translate(x, y)
	b.box(-23, -10, 46, 22, 4, cover)
	b.strokeBox(-23, -10, 46, 22, 4, 1.5, mixRGB(cover, 0x1b241f, .35))
	b.SetFillColor(core.RGB(page)).BeginPath().
		MoveTo(-19.5, -7.5).QuadTo(-10, -10.5, 0, -6.5).QuadTo(10, -10.5, 19.5, -7.5).
		LineTo(19.5, 8.5).QuadTo(10, 5.5, 0, 9.5).QuadTo(-10, 5.5, -19.5, 8.5).ClosePath().Fill()
	b.line(0, -6.5, 0, 9.5, 1.4, inkLine)
	b.lineAlpha(-14, -2, -4, -2, 1.4, inkLine, .7)
	b.lineAlpha(-14, 3, -5, 3, 1.4, inkLine, .7)
	b.lineAlpha(4, -2, 14, -2, 1.4, inkLine, .7)
	b.lineAlpha(5, 3, 14, 3, 1.4, inkLine, .7)
	b.Restore()
}

func (b brush) plushPropLaptop(x, y float32) {
	b.Save().Translate(x, y)
	shell := b.tone(0xd8e0dc, 0x8d9994)
	rim := b.tone(0x63736c, 0x434f4a)
	b.SetFillColor(core.RGB(shell)).SetStrokeColor(core.RGB(rim)).SetLineWidth(1.6).BeginPath().
		MoveTo(-16, 4).LineTo(-11, -22).LineTo(26, -22).LineTo(21, 4).ClosePath().Fill().Stroke()
	b.SetFillColor(core.RGB(0x273f3c)).BeginPath().
		MoveTo(-12.5, 1).LineTo(-8.5, -18.5).LineTo(22.5, -18.5).LineTo(18.5, 1).ClosePath().Fill()
	b.line(-6, -12, 9, -12, 1.6, 0x86d1b4)
	b.line(-7, -7, 14, -7, 1.6, 0xe8c36c)
	b.box(-22, 4, 48, 6.5, 2.5, b.tone(0xb8c4be, 0x6f7c76))
	b.strokeBox(-22, 4, 48, 6.5, 2.5, 1.4, rim)
	b.Restore()
}

func (b brush) plushPropCushion(x, y float32, colorIdx int) {
	c := at([]uint32{0x7fa693, 0xdda87a, 0xce8e79, 0x9aa98d}, colorIdx)
	if b.dark {
		c = mixRGB(c, 0x1d2621, .22)
	}
	stitch := mixRGB(c, 0xfff8eb, .55)
	edge := mixRGB(c, 0x3a3026, .35)
	b.Save().Translate(x, y)
	// Soft pinched throw-pillow silhouette with woven diamond stitch so it reads clearly as a fabric cushion.
	b.SetFillGradient(core.CanvasLinear(0, -14, 0, 14,
		core.GradientStop{Offset: 0, Color: core.RGB(mixRGB(c, 0xfff8eb, .24))},
		core.GradientStop{Offset: 1, Color: core.RGB(mixRGB(c, 0x3b3128, .18))})).
		BeginPath().
		MoveTo(-19, -12).QuadTo(0, -15, 19, -12).
		QuadTo(22, 0, 19, 12).QuadTo(0, 15, -19, 12).
		QuadTo(-22, 0, -19, -12).ClosePath().Fill()
	b.SetStrokeColor(core.RGB(edge)).SetLineWidth(1.4).Stroke()
	b.SetStrokeColor(core.RGBA(stitch, .75)).SetLineWidth(1.3).BeginPath().
		MoveTo(0, -7).LineTo(9, 0).LineTo(0, 7).LineTo(-9, 0).ClosePath().Stroke()
	b.Restore()
}

func (b brush) plushPropSnack(x, y float32) {
	b.Save().Translate(x, y)
	b.oval(0, 4, 17, 6.5, b.tone(0xe4dac8, 0x8c8476))
	b.oval(0, 2.5, 16, 5.8, b.tone(0xfaf5eb, 0xbab2a4))
	b.oval(-4.5, 0, 5.2, 4.0, b.tone(0xdfa556, 0xa87c3e))
	b.oval(4.5, .8, 5.0, 3.8, b.tone(0xe9ba6b, 0xb38e4c))
	b.dot(-5.2, -1, 1.2, 0xfff2cf)
	b.dot(3.8, -.2, 1.2, 0xfff2cf)
	b.Restore()
}

func (b brush) plushPropPlant(x, y float32) {
	b.Save().Translate(x, y)
	for _, a := range []float32{-.55, 0, .55} {
		b.Save().Translate(0, -14).Rotate(a)
		b.oval(0, -8, 4.2, 7.5, b.tone(0x55886d, 0x365b48))
		b.Restore()
	}
	b.fadeH(-9, -15, 18, 16, 3.5, b.tone(0xd88e6b, 0x945e46), b.tone(0xb36a4c, 0x6e4432))
	b.box(-10.5, -16, 21, 4.2, 1.5, b.tone(0xe29c7b, 0xa36b52))
	b.Restore()
}
