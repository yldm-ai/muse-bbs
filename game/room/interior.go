package main

import (
	"math"
	"time"

	"github.com/nsgo-dev/nsgo/core"
)

// interior draws the architectural shell of the tea room: warm alabaster plaster wall,
// deep forest wainscoting matching the site's palette, rich warm honey-oak floorboards
// (or smoked walnut at night), mullioned garden windows, built-in oak bookshelf,
// espresso bar with Mascot Mosi, Beijing wall clock, central hallway woven runner &
// botanical planters, and directional sunlight or evening warm lamp pools.
func (b brush) interior(w, h, wall float32, mood string) {
	b.SetLineJoin(core.JoinRound).SetLineCap(core.CapRound)
	small := h > 800

	// 1. Upper plaster wall — clean warm alabaster-cream in day, deep pine-slate at night.
	b.fade(0, 0, w, wall, 0, b.tone(0xf4f0e3, 0x182520), b.tone(0xebe4d2, 0x1e2e27))
	for x := float32(10); x < w; x += 22 {
		b.lineAlpha(x, 0, x, wall-36, 1, b.tone(0xd8ceb8, 0x2c4037), b.toneAlpha(.15, .12))
	}

	// 2. Lower deep-forest architectural wainscoting anchoring the site's signature green.
	wainscotTop := wall - 36
	b.fade(0, wainscotTop, w, 37, 0, b.tone(0x285143, 0x12201a), b.tone(0x1f4034, 0x0d1813))
	panelW := float32(46)
	for x := float32(10); x < w-10; x += panelW {
		pw := min(panelW-8, w-x-8)
		if pw > 12 {
			b.box(x, wainscotTop+7, pw, 22, 2, b.tone(0x23473a, 0x0f1c17))
			b.strokeBox(x, wainscotTop+7, pw, 22, 2, .95, b.tone(0x386655, 0x1e332a))
		}
	}
	b.slab(0, wainscotTop-4, w, 4, 2.5, 1, b.tone(0xd8b688, 0x6c533c), b.tone(0xbe9766, 0x563f2c), b.tone(0x7c5a3a, 0x35261a))
	b.box(0, wall-4, w, 5, 0, b.tone(0xe0d6c2, 0x23332b))
	b.lineAlpha(0, wall-4, w, wall-4, 1, b.tone(0xf7f2e6, 0x364d42), .62)

	// 3. Rich warm honey-oak floorboards (day) or smoked walnut (night) + natural light.
	b.floor(w, h, wall, small)

	// 4. Built-in architecture along the back wall.
	if small {
		b.window(w*.66, 22, w*.29, wall-42, true)
		b.shelf(6, 28, 56, wall-34)
		b.espressoBar(w*.28, wall+8, min(148, w*.48), true)
		b.plant(w-18, wall+20, .72)
		b.pendantLamp(w*.58, 52, .68)
	} else {
		b.window(w*.240, 20, w*.166, wall-42, true)
		b.window(w*.590, 20, w*.166, wall-42, false)
		b.shelf(w*.796, 28, w*.190, wall-24)
		b.espressoBar(w*.115, wall+9, w*.215, false)
		b.plant(w*.226, wall+20, min(.98, w/880))
		b.plant(w*.777, wall+22, min(1.02, w/860))
		b.clock(w*.5, wall-56, 18)
		if w > 820 {
			b.wallPicture(w*.447, wall-55, true)
			b.wallPicture(w*.553, wall-55, false)
		}
		b.pendantLamp(w*.155, 40, min(.84, w/1060))
		b.pendantLamp(w*.777, 38, min(.80, w/1100))
		b.vine(12, 10, 56)
		b.vine(w-13, 10, 58)

		// Cozy mid-room connectors tucked cleanly into the open floor pockets (zero overlap with rugs or plaques).
		if w > 720 {
			b.midTeaTrolley(w*.128, h*.565)
			b.terracottaPlant(w*.246, h*.582, .86)
			b.terracottaPlant(w*.752, h*.586, .86)
		}
	}

	// 5. Warm café string lights whose lit ratio reflects the room's mood.
	b.garland(w, moods[mood].Lit)

	// 6. Ceiling oak beam.
	b.slab(0, -2, w, 6, 4, 0, b.tone(0x946d49, 0x392b21), b.tone(0x785537, 0x2b2018), b.tone(0x523925, 0x1b140f))

	// 7. Slim architectural mood plaque mounted cleanly at top center.
	x, y, sw := boardPosition(w, small)
	b.shadow(x+sw/2, y+24, sw*.48, 4)
	b.box(x-1.5, y-1.5, sw+3, 27, 6, b.tone(0xcfa962, 0x6f5b3a))
	b.fade(x, y, sw, 24, 5, b.tone(0x165340, 0x16382b), b.tone(0x0f3f30, 0x0f2920))
	for _, pin := range []float32{x + 8, x + sw - 8} {
		b.dot(pin, y+12, 1.5, b.tone(0xf2cb6c, 0xc79e4a))
	}
}

func boardPosition(w float32, small bool) (float32, float32, float32) {
	if small {
		return w/2 - 74, 12, 148
	}
	sw := min(168, max(148, w*.17))
	return w/2 - sw/2, 18, sw
}

// floor draws warm natural honey-oak floorboards (richer wood warmth than washed-out putty,
// still clean and desaturated compared to v2's orange filter) or smoked dark walnut at night.
func (b brush) floor(w, h, y float32, small bool) {
	startY := y
	b.fade(0, y, w, h-y, 0, b.tone(0xc8ae89, 0x26221d), b.tone(0xd5be9b, 0x1e1b17))
	seamColor := b.tone(0x947855, 0x141210)
	hiColor := b.tone(0xead9be, 0x38322a)
	for i := 0; y < h; i++ {
		depth := float32(20) + float32(i)*1.3
		b.lineAlpha(0, y, w, y, 1, seamColor, b.toneAlpha(.30, .48))
		b.lineAlpha(0, y+1, w, y+1, .75, hiColor, b.toneAlpha(.28, .14))
		plankW := depth * 5.2
		offset := -plankW * float32((i*5)%7) / 7
		for x := offset; x < w; x += plankW {
			end := x + (x-w/2)*.024
			toneShift := (i*3 + int((x+w)/plankW)) % 4
			if toneShift == 0 {
				b.SetFillColor(core.RGBA(b.tone(0xe5d1b2, 0x332e27), b.toneAlpha(.26, .18))).
					BeginPath().MoveTo(x, y).LineTo(x+plankW, y).LineTo(end+plankW, y+depth).LineTo(end, y+depth).ClosePath().Fill()
			} else if toneShift == 2 {
				b.SetFillColor(core.RGBA(b.tone(0xb3956e, 0x191613), b.toneAlpha(.18, .22))).
					BeginPath().MoveTo(x, y).LineTo(x+plankW, y).LineTo(end+plankW, y+depth).LineTo(end, y+depth).ClosePath().Fill()
			}
			b.lineAlpha(x, y, end, y+depth, .9, seamColor, b.toneAlpha(.25, .40))
			for j := range 2 {
				gx := x + float32((i*17+j*41)%70)*plankW/100
				gy := y + depth*float32(j+1)/3
				b.lineAlpha(gx, gy, gx+plankW*.18, gy, .85, seamColor, b.toneAlpha(.14, .16))
			}
		}
		y += depth
	}

	// Grounding ambient shadow along the back wall baseboard and subtle cozy floor vignette.
	b.SetFillGradient(core.CanvasLinear(0, startY, 0, startY+28,
		core.GradientStop{Offset: 0, Color: core.RGBA(b.tone(0x3e2f1e, 0x070a08), b.toneAlpha(.24, .42))},
		core.GradientStop{Offset: 1, Color: core.RGBA(b.tone(0x3e2f1e, 0x070a08), 0)})).FillRect(0, startY, w, 28)
	b.SetFillGradient(core.CanvasLinear(0, h-40, 0, h,
		core.GradientStop{Offset: 0, Color: core.RGBA(b.tone(0x463524, 0x060a08), 0)},
		core.GradientStop{Offset: 1, Color: core.RGBA(b.tone(0x463524, 0x060a08), b.toneAlpha(.14, .28))})).FillRect(0, h-40, w, 40)

	if !b.dark {
		windows := []float32{.32, .675}
		if small {
			windows = []float32{.78}
		}
		for _, wx := range windows {
			b.Save().Translate(w*wx, startY).Transform(1, 0, -.32, 1, 0, 0)
			paneW := w * .072
			if small {
				paneW = w * .115
			}
			for j := range 2 {
				u := (float32(j) - .95) * (paneW + 7)
				b.SetFillGradient(core.CanvasLinear(0, 0, 0, 225,
					core.GradientStop{Offset: 0, Color: core.RGBA(0xfffbe4, .28)},
					core.GradientStop{Offset: .55, Color: core.RGBA(0xfff5cf, .12)},
					core.GradientStop{Offset: 1, Color: core.RGBA(0xfff5cf, 0)})).FillRect(u, 0, paneW, 225)
			}
			b.Restore()
		}
		// Subtle warm afternoon sun bounce in the heart of the room.
		if !small {
			b.pool(w*.35, h*.36, w*.18, 120, 0xffe8a6, .12)
			b.pool(w*.66, h*.36, w*.17, 115, 0xffe8a6, .11)
		}
	} else {
		if !small {
			b.pool(w*.32, startY+28, w*.10, 48, 0x8fb5c9, .08)
			b.pool(w*.68, startY+28, w*.10, 48, 0x8fb5c9, .07)
			b.pool(w*.14, 210, w*.17, 135, 0xffcc74, .21)
			b.pool(w*.39, 265, w*.20, 140, 0xffc86e, .20)
			b.pool(w*.64, 215, w*.16, 120, 0x7fd4c9, .10)
			b.pool(w*.86, 255, w*.18, 140, 0xffca72, .22)
			b.pool(w*.16, 465, w*.19, 135, 0xffca72, .22)
			b.pool(w*.86, 480, w*.17, 125, 0xffc66c, .16)
		} else {
			b.pool(w*.58, 175, w*.42, 130, 0xffcc78, .15)
			b.pool(w*.26, 200, w*.36, 110, 0xffca72, .14)
			b.pool(w*.74, 470, w*.38, 130, 0xffca72, .15)
			b.pool(w*.28, 660, w*.38, 130, 0xffca72, .16)
		}
	}
}

// midHallwayRunner places a subtle woven linen-and-sage runner across the central room spine to warm the heart of the floor.
func (b brush) midHallwayRunner(x, y, rw float32) {
	rh := float32(15)
	b.contactShadow(x, y+1.5, rw*.52, rh*.9)
	base := b.tone(0xdfd3bc, 0x2e3530)
	border := b.tone(0x527a6a, 0x355247)
	accent := b.tone(0xc78f56, 0x7a5938)
	b.box(x-rw/2, y-rh/2, rw, rh, 3, base)
	b.lineAlpha(x-rw/2+4, y-rh/2+3, x+rw/2-4, y-rh/2+3, 1.5, border, .75)
	b.lineAlpha(x-rw/2+4, y+rh/2-3, x+rw/2-4, y+rh/2-3, 1.5, border, .75)
	for j := range 5 {
		u := x - rw*.34 + float32(j)*rw*.17
		b.Save().Translate(u, y).Scale(1.2, .55).Rotate(math.Pi / 4)
		b.box(-2.8, -2.8, 5.6, 5.6, .5, accent)
		b.Restore()
	}
}

// midTeaTrolley places a compact oak tea-and-book side cart right in the center pocket between the zones.
func (b brush) midTeaTrolley(x, y float32) {
	b.Save().Translate(x, y)
	b.shadow(0, 8, 22, 6)
	leg := b.tone(0x6e4e36, 0x38281c)
	// Slender wheeled wooden tea trolley
	for _, side := range []float32{-1, 1} {
		b.line(side*13, -10, side*13, 8, 2.2, leg)
		b.dot(side*13, 9, 2.0, b.tone(0x3a423e, 0x1c2220))
	}
	b.slab(-15, 0, 30, 3.2, 2.2, 1, b.tone(0xd8bc95, 0x674f39), b.tone(0xbe9e74, 0x513c2a), leg)
	b.slab(-16, -11, 32, 4.2, 2.6, 1.2, b.tone(0xe0c59f, 0x6e553d), b.tone(0xc6a57c, 0x574230), leg)
	// Cozy ceramic teapot + folded tea towel on the cart
	b.oval(-5, -13.5, 5.2, 4.0, b.tone(0xc97b58, 0x87523b))
	b.dot(-5, -17.5, 1.5, b.tone(0xe6bd68, 0x9b7e42))
	b.cup(7, -10.5, .68, 0xf7f2e5)
	b.Restore()
}

// Warm matte-terracotta potted indoor botanical (adds warm clay accent against the cream walls & green foliage).
func (b brush) terracottaPlant(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.shadow(0, 2, 14, 4)
	for j := range 5 {
		ang := float32(j-2) * .42
		b.Save().Translate(0, -14).Rotate(ang)
		b.line(0, 0, 0, -12, 1.2, b.tone(0x365f4b, 0x213c2f))
		b.botanicalLeaf(0, -10, ang*.2, .76+float32(j%2)*.18,
			b.tone(at([]uint32{0x3d7258, 0x578c6c, 0x2f604a}, j), at([]uint32{0x254536, 0x305845, 0x1f3b2e}, j)),
			b.tone(0xa2c7ac, 0x48725d))
		b.Restore()
	}
	b.oval(0, .5, 9.5, 2.4, b.tone(0x9b6248, 0x543528))
	b.fadeH(-8.5, -15.5, 17, 15.5, 4, b.tone(0xd38866, 0x82513d), b.tone(0xad6548, 0x5c382a))
	b.box(-9.5, -16.5, 19, 3.6, 1.5, b.tone(0xde9675, 0x915d47))
	b.lineAlpha(-7.5, -9, 7.5, -9, 1.4, b.tone(0xf2dcc6, 0xb89e86), .55)
	b.Restore()
}

func (b brush) window(x, y, w, h float32, sun bool) {
	b.Save().Translate(x, y)
	if !b.dark {
		b.pool(w/2, h*.55, w*.85, h*.95, 0xfffef4, .28)
	}
	b.box(-4, -3, w+8, h+6, 12, b.tone(0x2c5244, 0x162821))
	b.box(-2, -1, w+4, h+2, 10, b.tone(0xf6f2e6, 0x263a31))
	b.box(1, 2, w-2, h-3, 8, b.tone(0x47685b, 0x14221c))

	b.Save().BeginPath().RoundRect(3.5, 4.5, w-7, h-7, 6.5).Clip()
	b.fade(0, 0, w, h, 0, b.tone(0xc2dad7, 0x12202c), b.tone(0xf4efe0, 0x27404c))
	if !b.dark {
		if sun {
			b.pool(w*.74, h*.30, w*.44, h*.54, 0xfff9d6, .58)
			b.dot(w*.74, h*.28, 8.0, 0xfff3ba)
		}
		for _, cx := range []float32{.22, .58} {
			b.ovalAlpha(w*cx, h*.28, 16, 4.2, 0xfffef8, .68)
			b.ovalAlpha(w*cx+5, h*.25, 9, 3.6, 0xfffef8, .58)
		}
	} else {
		if sun {
			b.pool(w*.72, h*.30, w*.26, h*.34, 0xdcebf2, .18)
			b.dot(w*.72, h*.28, 6.5, 0xf2ebd2)
			b.dot(w*.72+2.6, h*.28-1.6, 5.4, 0x192b39)
		}
		for j := range 14 {
			sx := float32((j*53+11)%100) * w / 100
			sy := float32((j*29+7)%46) * h / 100
			b.ovalAlpha(sx, sy, .85, .85, 0xf5f0dc, .68)
		}
	}
	b.SetFillColor(core.RGB(b.tone(0xb3c8bc, 0x1e333c))).BeginPath().
		MoveTo(0, h).LineTo(0, h*.62).
		QuadTo(w*.34, h*.48, w*.65, h*.61).
		QuadTo(w*.85, h*.67, w, h*.55).
		LineTo(w, h).ClosePath().Fill()
	b.SetFillColor(core.RGB(b.tone(0x88ab9a, 0x16292d))).BeginPath().
		MoveTo(0, h).LineTo(0, h*.76).
		QuadTo(w*.28, h*.66, w*.58, h*.75).
		QuadTo(w*.82, h*.81, w, h*.69).
		LineTo(w, h).ClosePath().Fill()
	canopyDark := b.tone(0x557d6c, 0x101f20)
	canopyMid := b.tone(0x6d9683, 0x182d2c)
	tufts := [][3]float32{{.08, .92, 13}, {.20, .96, 10}, {.37, .94, 15}, {.52, .97, 11}, {.70, .93, 14}, {.84, .95, 12}, {.95, .91, 13}}
	for i, tf := range tufts {
		tx, ty, r := w*tf[0], h*tf[1], tf[2]
		b.oval(tx, ty, r*1.15, r*.72, canopyDark)
		if i%2 == 0 {
			b.oval(tx+r*.35, ty-r*.25, r*.72, r*.55, canopyMid)
		}
	}
	b.Save().Transform(1, 0, -.35, 1, 0, 0)
	b.boxAlpha(w*.28, 0, 12, h, 0, 0xffffff, b.toneAlpha(.14, .05))
	b.boxAlpha(w*.38, 0, 4, h, 0, 0xffffff, b.toneAlpha(.10, .04))
	b.Restore()
	b.Restore()

	u := w / 2
	b.box(u-2, 2, 4, h-3, 0, b.tone(0xf2ede0, 0x263a31))
	b.lineAlpha(u-2, 2, u-2, h-1, .7, b.tone(0x3a5b4d, 0x111c17), .5)
	b.box(2, h*.56, w-4, 3.5, 0, b.tone(0xf2ede0, 0x263a31))
	b.lineAlpha(2, h*.56+3.5, w-2, h*.56+3.5, .7, b.tone(0x3a5b4d, 0x111c17), .4)

	b.slab(-7, h-2, w+14, 4, 3.5, 1.5, b.tone(0xdcb98b, 0x674f39), b.tone(0xc09b6c, 0x513c2a), b.tone(0x7c5a3a, 0x312318))
	b.miniHerbPot(w*.16, h-2)
	b.Restore()
}

func (b brush) miniHerbPot(x, y float32) {
	b.Save().Translate(x, y)
	b.contactShadow(0, .5, 6.5, 1.8)
	for _, a := range []float32{-.55, -.15, .28, .62} {
		b.Save().Translate(0, -9).Rotate(a)
		b.line(0, 0, 0, -7, 1.1, b.tone(0x416c57, 0x294a3b))
		b.oval(0, -8.5, 2.3, 3.8, b.tone(0x5b8e73, 0x36604c))
		b.Restore()
	}
	b.fadeH(-4.5, -10, 9, 9.5, 2, b.tone(0xd88e6b, 0x9c6750), b.tone(0xb36a4c, 0x704938))
	b.box(-5.2, -10.5, 10.4, 2.5, 1, b.tone(0xe29d7b, 0xab745b))
	b.Restore()
}

func (b brush) garland(w float32, lit float64) {
	n := max(8, int(w/54))
	for i := range n {
		u, v := w*float32(i)/float32(n), w*float32(i+1)/float32(n)
		b.SetLineWidth(1.0).SetStrokeColor(core.RGBA(b.tone(0x4a554c, 0x2b3b34), .65)).
			BeginPath().MoveTo(u, 8).QuadTo((u+v)/2, 20, v, 8).Stroke()
		x := (u + v) / 2
		isLit := i < int(math.Ceil(lit*float64(n)))
		b.box(x-1.2, 13, 2.4, 2.8, .6, b.tone(0x4d4338, 0x332b24))
		if isLit {
			b.pool(x, 17, 12, 11, 0xffd970, b.toneAlpha(.42, .56))
			b.dot(x, 17, 2.5, 0xfff2b0)
		} else {
			b.dot(x, 17, 2.0, b.tone(0xb8b1a1, 0x3e4c45))
		}
	}
}

func (b brush) clock(x, y, r float32) {
	b.contactShadow(x+1, y+2.5, r+1, r*.95)
	b.dot(x, y, r, b.tone(0x7c5a3e, 0x4b3828))
	b.dot(x, y, r-2, b.tone(0xc29c6e, 0x745940))
	b.dot(x, y, r-3.2, b.tone(0xfbf8ef, 0xd8d3c5))
	b.Save().Translate(x, y)
	for i := range 12 {
		b.Rotate(math.Pi / 6)
		dotR := float32(.7)
		if i%3 == 2 {
			dotR = 1.15
		}
		b.dot(0, 5.2-r, dotR, b.tone(0x52645a, 0x404e46))
	}
	now := time.Now().UTC()
	hour, minute := float32((now.Hour()+8)%12), float32(now.Minute())
	b.Rotate((hour + minute/60) * math.Pi / 6)
	b.line(0, 1.5, 0, -r*.44, 2.0, 0x263830)
	b.Restore()
	b.Save().Translate(x, y).Rotate(minute * math.Pi / 30)
	b.line(0, 2, 0, -r*.66, 1.3, 0x263830)
	b.dot(0, 0, 1.8, 0xd98e32)
	b.Restore()
}

func (b brush) pendantLamp(x, y, s float32) {
	b.lineAlpha(x, 6, x, y-2, 1.3, b.tone(0x4b4238, 0x2c3631), .85)
	b.Save().Translate(x, y).Scale(s, s)
	if b.dark {
		b.pool(0, 24, 74, 88, 0xffc766, .32)
		b.pool(0, 16, 28, 28, 0xfff0b2, .50)
	} else {
		b.pool(0, 20, 44, 48, 0xffea9e, .30)
	}
	b.box(-3.5, -5, 7, 6, 1.5, b.tone(0xcca254, 0x9b793e))
	b.SetFillColor(core.RGB(b.tone(0x265242, 0x1e3f33))).BeginPath().
		MoveTo(-18, 12).QuadTo(-12, -2, 0, -1).QuadTo(12, -2, 18, 12).ClosePath().Fill()
	b.lineAlpha(-12, 5, -4, 1, 1.2, 0x5c8c79, .48)
	b.oval(0, 12, 18, 2.8, b.tone(0xc2954a, 0x8d6c35))
	b.oval(0, 12.5, 15, 2.0, b.tone(0xfef2c2, 0xffe494))
	b.dot(0, 12.5, 4.4, 0xfff7cf)
	b.Restore()
}

func (b brush) botanicalLeaf(x, y, angle, s float32, mainC, ribC uint32) {
	b.Save().Translate(x, y).Rotate(angle).Scale(s, s)
	b.SetFillColor(core.RGB(mainC)).BeginPath().
		MoveTo(0, 0).CubicTo(-6.5, -4.5, -6, -13, 0, -18).CubicTo(6, -13, 6.5, -4.5, 0, 0).Fill()
	b.lineAlpha(0, -1, 0, -14, .8, ribC, .65)
	b.Restore()
}

func (b brush) vine(x, y, h float32) {
	b.lineAlpha(x, y, x, y+h, 1.1, b.tone(0x476d57, 0x264134), .85)
	for j := range int(h / 7) {
		side := float32(2*(j%2) - 1)
		c := b.tone(at([]uint32{0x3c6d56, 0x568468, 0x6f9672}, j), at([]uint32{0x234436, 0x2d5443, 0x1e3a2e}, j))
		b.botanicalLeaf(x, y+float32(j)*7+4, 2.15*side, .60-float32(j)*.025, c, b.tone(0x9dc0a6, 0x45705c))
	}
}

func (b brush) plant(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.shadow(0, 2, 16, 4.5)
	for j := range 5 {
		ang := float32(j-2) * .42
		b.Save().Translate(0, -17).Rotate(ang)
		b.line(0, 0, 0, -15, 1.3, b.tone(0x365b49, 0x1f392d))
		b.botanicalLeaf(0, -12, ang*.2, .88+float32(j%2)*.18, b.tone(0x2d5a47, 0x1c3a2d), b.tone(0x638f78, 0x355c4a))
		b.Restore()
	}
	for j := range 5 {
		ang := float32(j-2)*.36 + .14
		b.Save().Translate(0, -15).Rotate(ang)
		b.line(0, 0, 0, -10, 1.2, b.tone(0x426f58, 0x274738))
		b.botanicalLeaf(0, -8, ang*.22, .78+float32((j+1)%2)*.22,
			b.tone(at([]uint32{0x4d8267, 0x649473, 0x3d7058}, j), at([]uint32{0x2b4f3e, 0x355f4a, 0x244435}, j)),
			b.tone(0xa6c8ad, 0x4f7a64))
		b.Restore()
	}
	b.oval(0, .5, 10.5, 2.6, b.tone(0xb3936c, 0x5c4835))
	b.fadeH(-9.5, -18, 19, 18, 4.5, b.tone(0xf3eee2, 0x7b786d), b.tone(0xd3c9b7, 0x504e47))
	b.box(-10.5, -19, 21, 4, 1.8, b.tone(0xf8f4ea, 0x8e8a7d))
	b.lineAlpha(-8, -11, 8, -11, 1.6, b.tone(0x3a6453, 0x264438), .75)
	b.Restore()
}

func (b brush) shelf(x, y, w, h float32) {
	b.shadow(x+w/2, y+h+4, w*.52, 6)
	b.box(x-2, y, w+4, h+4, 3, b.tone(0x6f4f36, 0x33251b))
	b.fade(x+3, y+3, w-6, h-3, 1, b.tone(0x4a3526, 0x1d1612), b.tone(0x634834, 0x271e17))
	palette := []uint32{0x2b5d4c, 0xc26e50, 0xdeb86e, 0x4d6f7e, 0x7a9672, 0x945b62, 0xd49d44, 0xe8ddc6}
	for i := range 3 {
		sy := y + h*float32(i+1)/3
		sx := x + 6
		for j := 0; sx+8 < x+w-5; j++ {
			if i == 1 && j == 3 && w > 110 {
				b.stack(sx+14, sy-2)
				sx += 34
				continue
			}
			bw := float32(6 + (j*3+i)%4)
			bh := float32(13 + (j*5+i*7)%9)
			c := at(palette, i*3+j)
			if b.dark {
				c = mixRGB(c, 0x181f1b, .34)
			}
			b.box(sx, sy-bh, bw, bh, .8, c)
			b.lineAlpha(sx+1, sy-bh+3.2, sx+bw-1, sy-bh+3.2, .8, 0xf6ebd4, .58)
			sx += bw + 1.2
		}
		b.slab(x-2, sy-3, w+4, 2.5, 2.5, 1, b.tone(0xd0ab7e, 0x5d4531), b.tone(0xb58e60, 0x483525), b.tone(0x6c4c34, 0x2b1f16))
	}
	b.slab(x-4, y-2, w+8, 3.5, 3, 1.5, b.tone(0xd8b68a, 0x674e38), b.tone(0xba9467, 0x4e3928), b.tone(0x6c4c34, 0x2b1f16))
	b.vine(x+w*.76, y+2, 34)
}

func (b brush) espressoBar(x, y, w float32, small bool) {
	b.Save().Translate(x, y)
	b.shadow(0, 12, w*.56, 10)
	b.box(-w/2, -25, w, 37, 3, b.tone(0x214739, 0x12261e))
	for j := range int(w / 10) {
		u := -w/2 + 4 + float32(j*10)
		b.box(u, -22, 7, 31, 1.5, b.tone(0x2d5a49, 0x193228))
	}
	b.slab(-w/2-4, -31, w+8, 6, 4.5, 2, b.tone(0xe0c298, 0x6d543d), b.tone(0xc4a073, 0x56412f), b.tone(0x7c5a3c, 0x33251a))

	if w > 125 || small {
		u := -w * .31
		b.fadeH(u-16, -65, 32, 34, 4, b.tone(0x528470, 0x2c4e41), b.tone(0x2d5647, 0x1b332a))
		b.box(u-13, -49, 26, 16, 1.8, b.tone(0x28322e, 0x151c19))
		b.dot(u-7, -57, 4.5, b.tone(0xf6f0e0, 0xc9c2b2))
		b.line(u-7, -57, u-5.5, -59.5, .9, 0x2b3832)
		b.dot(u+4, -57, 1.9, 0xf2c249)
		b.dot(u+10, -57, 1.9, 0xe0764a)
		b.line(u-1, -47, u+11, -47, 2.2, b.tone(0xcfa55e, 0x8f7141))
		b.cup(u-3, -33, .86, 0xf8f3e6)
		b.cup(u+3, -65, .76, 0xf3ead8)
	}
	if w > 165 {
		b.box(w*.25-4, -41, 8.5, 10.5, 2, b.tone(0xd89f4c, 0x8d6934))
		b.box(w*.25-4.5, -43, 9.5, 2.5, 1, b.tone(0x8c6644, 0x563f2c))
		b.miniHerbPot(w*.39, -31)
	}

	// Cheerful plush hooded site mascot tending the espresso bar, waving with a warm tea cup beside it.
	b.contactShadow(6, -31, 24, 3.6)
	if small {
		b.Save().Translate(6, -77)
		b.plushMuse(Look{Color: 0, Eyes: 1, Top: 0}, .36, 0, 0, "bar", 0, 0, true)
		b.Restore()
		b.cup(27, -31, .76, 0xf7f2e5)
	} else {
		b.Save().Translate(6, -86)
		b.plushMuse(Look{Color: 0, Eyes: 1, Top: 0}, .43, 0, 0, "bar", 0, 0, true)
		b.Restore()
		b.cup(33, -31, .84, 0xf7f2e5)
		b.steam(33, -40, .72)
	}
	b.Restore()
}

func (b brush) wallPicture(x, y float32, landscape bool) {
	b.contactShadow(x+.5, y+13, 12, 2.5)
	b.box(x-13, y-12, 26, 26, 2, b.tone(0x75543a, 0x3b2c20))
	b.box(x-11, y-10, 22, 22, 1.2, b.tone(0xf8f4ea, 0xc8c2b3))
	if !landscape {
		b.box(x-8.5, y-7.5, 17, 17, 1, b.tone(0xe6d3b6, 0x3c342b))
		b.cup(x-.5, y+5, .74, b.tone(0x3a6756, 0x4c7a69))
		return
	}
	b.box(x-8.5, y-7.5, 17, 17, 1, b.tone(0xd3e3db, 0x263a37))
	b.dot(x+2.5, y-2.5, 3.0, b.tone(0xf7df86, 0xd8c37c))
	b.SetFillColor(core.RGB(b.tone(0x4b7a65, 0x1b342b))).BeginPath().
		MoveTo(x-8.5, y+4.5).LineTo(x-2.5, y-1.5).LineTo(x+3.5, y+5).LineTo(x+8.5, y+2.5).LineTo(x+8.5, y+9.5).LineTo(x-8.5, y+9.5).ClosePath().Fill()
}
