package main

import (
	"math"
	"time"

	"github.com/nsgo-dev/nsgo/core"
)

// The wall, skylight, and floorboards run behind every group of seats.
func (b brush) interior(w, h, wall float32, mood string) {
	b.SetLineJoin(core.JoinRound).SetLineCap(core.CapRound)
	b.fade(0, 0, w, wall, 0, b.tone(0xebb680, 0x392635), b.tone(0xffe4ae, 0x85503f))
	for x := float32(7); x < w; x += 18 {
		b.SetAlpha(.15)
		b.line(x, 0, x, wall, 1, b.tone(0xffefcd, 0xfcaf69))
		b.SetAlpha(1)
	}
	b.fade(0, wall-26, w, 27, 0, b.tone(0xd28c54, 0x673b39), b.tone(0xa65f3d, 0x472b33))
	for x := float32(8); x < w; x += 22 {
		b.line(x, wall-26, x, wall, 1, b.tone(0xb76f42, 0x543137))
	}
	b.wood(0, wall-30, w, 6)
	b.wood(0, wall-6, w, 8)
	b.floor(w, h, wall)
	// Woodwork and a small espresso bar on the far left.
	small := h > 800
	if small {
		b.window(w*.71, 28, w*.25, wall-43, true)
		b.shelf(5, 37, 62, wall-44)
		b.bar(w*.245, wall+6, min(142, w*.45), true)
		b.plant(w-20, wall+24, .66)
		b.lamp(w*.63, 62, .64)
	} else {
		b.window(w*.215, 24, w*.18, wall-43, true)
		b.window(w*.605, 24, w*.18, wall-43, false)
		b.shelf(w*.81, 29, w*.18, wall-22)
		b.bar(w*.125, wall+11, w*.235, false)
		b.plant(w*.213, wall+28, min(1.12, w/760))
		b.plant(w*.792, wall+32, min(1.21, w/761))
		b.clock(w*.5, wall-56, 20)
		for _, x := range []float32{.17, .801} {
			b.lamp(w*x, 46, min(.88, w/1000))
		}
		if w > 820 {
			b.wallPicture(w*.45, 93, true)
			b.wallPicture(w*.55, 93, false)
		}
		b.vine(12, 12, 64)
		b.vine(w-14, 12, 65)
	}
	b.garland(w, moods[mood].Lit)
	b.wood(0, -4, w, 13)
	// The status board hangs from the beam, clear of the occupants.
	x, y, sw := boardPosition(w, small)
	for _, pin := range []float32{x + 21, x + sw - 21} {
		b.line(pin, 8, pin, y+3, 1.8, 0x6a4330)
	}
	b.box(x-3, y-3, sw+6, 36, 7, 0x713b2c)
	b.fade(x-1, y-1, sw+2, 31, 5, 0xe9a65f, 0xb46b40)
	b.box(x+2, y+2, sw-4, 25, 4, 0x284d43)
	for _, pin := range []float32{x + 8, x + sw - 8} {
		b.dot(pin, y+14, 1.6, 0xffcf71)
	}
}

func boardPosition(w float32, small bool) (float32, float32, float32) {
	if small {
		return w/2 - 79, 16, 158
	}
	sw := min(177, max(156, w*.19))
	return w/2 - sw/2, 29, sw
}

func (b brush) floor(w, h, y float32) {
	b.fade(0, y, w, h-y, 0, b.tone(0xca8351, 0x422638), b.tone(0xf9c995, 0x774338))
	for i := 0; y < h; i++ {
		depth := float32(21 + i*2)
		wood := b.tone(0x884c31, 0x301828)
		b.SetAlpha(.16)
		b.line(0, y, w, y, 1.3, wood)
		b.line(0, y+1, w, y+1, .9, 0xffdda2)
		width := depth * 5.4
		for x := -width * float32((i*5)%7) / 7; x < w; x += width {
			end := x + (x-w/2)*.034
			b.line(x, y, end, y+depth, 1, wood)
			b.SetAlpha(.07)
			if (i+int((x+w)/width))%3 == 0 {
				b.SetFillColor(core.RGB(0xffecaf)).BeginPath().MoveTo(x, y).LineTo(x+width, y).LineTo(end+width, y+depth).LineTo(end, y+depth).ClosePath().Fill()
			}
			for j := range 4 {
				a := x + float32((i*13+j*37)%84)*width/112
				v := y + depth*float32(j+1)/5
				b.line(a, v, a+width*.19, v, 1.2, wood)
			}
			b.SetAlpha(.16)
		}
		b.SetAlpha(1)
		y += depth
	}
	b.pool(w/2, 145, w*.95, 41, 0x4d1e25, .29)
	b.pool(w/2, h, w*.81, 94, 0x4d1e25, .14)
	for _, x := range []float32{.29, .7} {
		if !b.dark {
			// Warm light through the two window frames.
			b.Save().Translate(w*x, 148).Transform(1, 0, -.38, 1, 0, 0)
			for j := range 2 {
				u := float32(j-1) * w * .083
				b.SetFillGradient(core.CanvasLinear(0, 0, 0, 199, core.GradientStop{Offset: 0, Color: core.RGBA(0xfff9c7, .35)}, core.GradientStop{Offset: 1, Color: core.RGBA(0xffefa7, 0)})).FillRect(u, 0, w*.076, 199)
			}
			b.Restore()
		}
		b.pool(w*x, 200, w*.31, 250, 0xffdb85, .4)
		b.pool(w*x, 480, w*.33, 186, 0xffbd58, .21)
	}
}

func (b brush) wood(x, y, w, h float32) {
	b.box(x, y+2, w, h, 2, 0x663730)
	b.fade(x, y, w, h, 2, b.tone(0xffce86, 0xe99551), b.tone(0xbc6a3d, 0x92412f))
	b.line(x+2, y+1, x+w-2, y+1, 1, 0xffdb96)
}

func (b brush) window(x, y, w, h float32, sun bool) {
	b.Save().Translate(x, y)
	b.pool(w/2, h*.6, w, 1.28*h, 0xffc576, .57)
	b.box(-5, -4, w+10, h+10, 19, 0x965337)
	b.box(-3, -2, w+6, h+6, 17, 0xffc881)
	b.box(0, 1, w, h, 15, 0x734239)
	b.Save().BeginPath().RoundRect(4, 5, w-8, h-6, 13).Clip()
	b.fade(0, 2, w, h, 0, b.tone(0x96d3d7, 0x192345), b.tone(0xffeaa6, 0x926387))
	b.pool(w*.72, h*.37, w*.52, h*.7, 0xffefad, .62)
	if sun {
		b.dot(w*.72, h*.34, 10, 0xfff5ba)
	}
	if b.dark {
		if sun {
			b.dot(w*.72+4, h*.34-3, 8, 0x444467)
		}
		for j := range 15 {
			b.dot(float32(j*47%127)*w/127, float32(j*23%53)+5, 1, 0xfff6dd)
		}
	} else {
		for _, u := range []float32{.12, .3, .89} {
			b.oval(u*w, h*.35, 18, 4, 0xfff4d3)
			b.oval(u*w+4, h*.33, 9, 6, 0xfff4d3)
		}
	}
	for i := range 2 {
		base := h * (.61 + float32(i)*.2)
		c := b.tone(0x9db988, 0x454269)
		if i == 1 {
			c = b.tone(0x528676, 0x263457)
		}
		b.SetFillColor(core.RGB(c)).BeginPath().MoveTo(0, h).LineTo(0, base)
		b.QuadTo(w*.32, base-30, w*.6, base).QuadTo(w*.8, base+13, w, base-20).LineTo(w, h).ClosePath().Fill()
	}
	for i := range int(w/10) + 1 {
		u := float32(10 * i)
		v := h - 10 - float32(i*17%16)
		b.box(u, v, 11, h-v, 1, b.tone(0x467465, 0x172842))
		b.box(u+3, v+3, 3, 4, 1, 0xffdb81)
	}
	b.Restore()
	u := w / 2
	b.box(u-2, 1, 5, h, 0, 0x975737)
	b.line(u-1, 4, u-1, h, 1, 0xffce81)
	b.box(3, h*.58, w-6, 4, 1, 0x975737)
	b.wood(-9, h-1, w+18, 8)
	b.plant(w*.14, h, .52)
	b.Restore()
}

func (b brush) garland(w float32, lit float64) {
	n := max(7, int(w/41))
	for i := range n {
		u, v := w*float32(i)/float32(n), w*float32(i+1)/float32(n)
		b.SetLineWidth(1.5).SetStrokeColor(core.RGB(0x57372d)).BeginPath().MoveTo(u, 7).QuadTo((u+v)/2, 26, v, 7).Stroke()
		x := (u + v) / 2
		c := uint32(0x9f7356)
		if i < int(math.Ceil(lit*float64(n))) {
			b.pool(x, 20, 16, 15, 0xffda68, .85)
			c = at([]uint32{0xfff5a0, 0xffab6d, 0xfffbd3}, i)
		}
		b.box(x-2, 15, 4, 4, 1, 0x644031)
		b.dot(x, 20, 3.4, c)
	}
}

func (b brush) clock(x, y, r float32) {
	b.dot(x+1, y+2, r+1, 0x804531)
	b.dot(x, y, r, 0x9c5537)
	b.dot(x, y, r-2, 0xffbd66)
	b.dot(x, y, r-4, 0xffebc3)
	b.Save().Translate(x, y)
	for range 12 {
		b.Rotate(math.Pi / 6)
		b.dot(0, 6-r, .95, 0xa47046)
	}
	// The page shows Beijing time. Read the clock again on scene refresh.
	now := time.Now().UTC()
	hour, minute := float32((now.Hour()+8)%12), float32(now.Minute())
	b.Rotate((hour + minute/60) * math.Pi / 6)
	b.line(0, 0, 0, -8, 2.4, 0x64352d)
	b.Restore()
	b.Save().Translate(x, y).Rotate(minute * math.Pi / 30)
	b.line(0, 0, 0, -12, 1.6, 0x64352d)
	b.dot(0, 0, 2.5, 0xe06638)
	b.Restore()
}

func (b brush) lamp(x, y, s float32) {
	b.line(x, 0, x, y, 1.8, 0x5a342d)
	b.Save().Translate(x, y).Scale(s, s)
	b.pool(0, 21, 84, 103, 0xffb93e, .65)
	b.pool(0, 18, 43, 43, 0xffef97, .75)
	b.dot(0, 14, 8, 0xfff6c2)
	b.box(-6, -6, 12, 12, 3, 0x845035)
	b.SetFillColor(core.RGB(0x3e6956)).BeginPath().MoveTo(-22, 14).QuadTo(-15, -4, 0, -2).QuadTo(15, -4, 22, 14).ClosePath().Fill()
	b.oval(0, 14, 22, 3.6, 0xc87c36)
	b.oval(0, 15, 19, 2.5, 0xfff29f)
	b.Restore()
}

func (b brush) leaf(x, y, angle, s float32, c uint32) {
	b.Save().Translate(x, y).Rotate(angle).Scale(s, s)
	b.SetFillColor(core.RGB(c)).BeginPath().MoveTo(0, 0).CubicTo(-12, -6, -8, -17, 0, -23).CubicTo(7, -15, 9, -9, 0, 0).Fill()
	b.line(0, 0, 0, -14, 1, 0xb0bf69)
	b.Restore()
}
func (b brush) vine(x, y, h float32) {
	b.line(x, y, x, y+h, 1.6, 0x50683d)
	for j := range int(h / 7) {
		side := float32(2*(j%2) - 1)
		b.leaf(x, y+float32(j)*7, 2.25*side, .77-float32(j)*.04, b.tone(at([]uint32{0x41765a, 0x789345, 0x59854c}, j), 0x305348))
	}
}

func (b brush) plant(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.shadow(0, 1, 23, 5)
	for j := range 7 {
		angle := float32(j-3) * .45
		b.Save().Translate(0, -15).Rotate(angle)
		b.line(0, 0, 0, -15, 1.9, 0x446337)
		b.leaf(0, -10, angle*.25, .93+float32(j%2)*.42, at([]uint32{0x356951, 0x94a34b, 0x528658, 0x76a653}, j))
		b.Restore()
	}
	b.fade(-10, -17, 20, 17, 5, 0xffbc72, 0xb65333)
	b.box(-12, -18, 24, 5, 2, 0xf58e55)
	b.box(-9, -10, 18, 3, 1, 0xffd68a)
	b.Restore()
}

func (b brush) shelf(x, y, w, h float32) {
	b.box(x-2, y, w+4, h+4, 3, 0x7e4130)
	b.fade(x+4, y+3, w-8, h-4, 0, 0x49282a, 0x75412f)
	for i := range 3 {
		sy := y + h*float32(i+1)/3
		for j := 0; float32(j*9)+12 < w; j++ {
			sx := x + 6 + float32(j*9)
			if i == 1 && j >= 2 && j <= 6 && w > 115 {
				if j == 4 {
					b.stack(sx, sy-3)
				}
				continue
			}
			height := 14 + float32((j*5+i*7)%12)
			c := at([]uint32{0xb65839, 0xe19742, 0x438178, 0x99a85e, 0xf9d386, 0x867093, 0xb94f36}, i+j)
			b.box(sx, sy-height, 8, height, 1, c)
			b.line(sx+1, sy-height+4, sx+6, sy-height+4, 1.2, 0xffdf9a)
		}
		b.wood(x-3, sy-2, w+6, 5)
	}
	b.wood(x-5, y-2, w+10, 6)
	b.vine(x+w*.7, y+1, 39)
}

func (b brush) bar(x, y, w float32, small bool) {
	b.Save().Translate(x, y)
	b.shadow(0, 16, w*.63, 17)
	b.box(-w/2, -27, w, 44, 4, 0x7f4931)
	for j := range int(w / 13) {
		b.box(-w/2+4+float32(j*13), -23, 10, 36, 2, b.tone(0xc37b42, 0x984932))
	}
	b.wood(-w/2-5, -33, w+10, 10)
	// Stove enamel, gauge, portafilter and stacked cups.
	if w > 144 || small {
		u := -w * .32
		if small {
			u = -w * .33
		}
		b.fade(u-21, -75, 42, 42, 5, 0x78aa8e, 0x326052)
		b.box(u-18, -56, 36, 20, 2, 0x42312b)
		b.dot(u-11, -66, 6, 0xffe9ba)
		b.line(u-11, -66, u-9, -69, 1.1, 0x603d28)
		b.dot(u+4, -66, 2.6, 0xffcb55)
		b.dot(u+12, -66, 2.6, 0xf5874a)
		b.line(u, -55, u+15, -55, 3, 0xe3af70)
		b.cup(u-4, -36, 1.1, 0xffe1a6)
		b.cup(u+2, -75, .93, 0xfbf0c8)
	}
	if w > 177 {
		b.plant(w*.4, -33, .78)
	}
	b.shadow(6, -33, 35, 4)
	if small {
		drawShapes(b.Drawing, mascot, -17, -79, 58, 230, ink)
	} else {
		drawShapes(b.Drawing, mascot, -29, -90, 71, 230, ink)
	}
	b.Restore()
}

func (b brush) wallPicture(x, y float32, landscape bool) {
	b.line(x-10, y-10, x, y-22, 1.2, 0x85512e)
	b.line(x+10, y-10, x, y-22, 1.2, 0x85512e)
	b.box(x-15, y-14, 30, 31, 2, 0x82422a)
	b.box(x-13, y-12, 26, 27, 2, 0xffe5ae)
	if !landscape {
		b.box(x-10, y-9, 20, 20, 1, 0xdf8054)
		b.cup(x, y+7, 1.1, 0xffe9b8)
		return
	}
	b.box(x-10, y-9, 20, 20, 1, 0x86b8a1)
	b.dot(x+3, y-3, 4, 0xffec8e)
	b.SetFillColor(core.RGB(0x36705b)).BeginPath().MoveTo(x-10, y+5).LineTo(x-4, y-2).LineTo(x+4, y+6).LineTo(x+10, y+3).LineTo(x+10, y+11).LineTo(x-10, y+11).ClosePath().Fill()
}
