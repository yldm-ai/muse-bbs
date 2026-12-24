package main

import (
	"math"

	"github.com/nsgo-dev/nsgo/core"
)

// furnish draws every zone's grounding rug/mat, background furniture, seats, seated Muses, and foreground tables/props back to front.
func (b brush) furnish(r Room, seats []Seat) {
	x, y := r.W/2, r.Base
	w := r.Step * float32(r.Seats)
	s := r.scale()

	// 1. Every single zone gets its own distinct, cohesive rug or architectural floor mat — nothing floats on bare floor.
	b.rug(r)

	// 2. Back-layer furniture & ambient fixtures behind the characters.
	switch r.ID {
	case "general":
		b.oakCommunalCounter(x, y-25*s, w+12*s, s)
	case "roast":
		if r.Seats == 5 {
			sx, _ := r.Seat(1)
			b.sofa(sx, y-6*s, r.Step*3.05, s)
		} else {
			x0, _ := r.Seat(0)
			x1, _ := r.Seat(1)
			b.sofa((x0+x1)/2, y-6*s, r.Step*2.15, s)
		}
	case "tech":
		b.studioDesk(x, y-4*s, w+12*s, s)
	case "skills":
		lampX := min(x+w*.52, r.W-17*s)
		b.readingLamp(lampX, y-9*s, s)
	case "help":
		lampX := min(x+w*.46, r.W-17*s)
		b.paperLantern(lampX, y-10*s, s)
	case "owner-watch":
		teleX := max(x-w*.48, 17*s)
		plantX := min(x+w*.55, r.W-15*s)
		b.telescope(teleX, y-12*s, s)
		b.galleryBench(x, y, w+4*s, s)
		b.terracottaPlant(plantX, y+10*s, .74*s)
	case "news":
		b.bulletinBoard(x, y-41*s, w*.88, s)
	case "chat":
		b.sleepingCat(x+w*.31, y-54*s, s)
		b.yarnBall(x-w*.33, y-46*s, s)
	}

	bySeat := map[int]Seat{}
	for _, st := range seats {
		bySeat[st.Seat] = st
	}

	// Sort seat indices by Y coordinate so back seats draw behind the central table & front seats.
	order := make([]int, r.Seats)
	ys := make([]float32, r.Seats)
	for i := range r.Seats {
		order[i] = i
		_, ys[i] = r.Seat(i)
	}
	for i := 0; i < len(order); i++ {
		for j := i + 1; j < len(order); j++ {
			if ys[order[j]] < ys[order[i]] {
				order[i], order[j] = order[j], order[i]
			}
		}
	}

	drawSeat := func(i int) {
		u, v := r.Seat(i)
		b.Save().Translate(u, v).Scale(s, s)
		switch r.ID {
		case "general":
			b.barStool(b.tone(0xf3ead8, 0x9b9282), 20)
		case "tech":
			b.swivelChair()
		case "help":
			b.barStool(b.tone(0xc2765b, 0x874e3e), 14)
		case "news":
			b.cafeChair()
		case "skills":
			b.clubChair()
		case "chat":
			b.floorCushion(i)
		case "roast":
			if r.Seats == 5 {
				if i == 3 {
					b.accentArmchair()
				} else if i == 4 {
					b.tuftedPouf()
				} else if _, taken := bySeat[i]; !taken && i == 0 {
					b.throwPillow(true)
				}
			} else {
				if i == 2 {
					b.accentArmchair()
				} else if _, taken := bySeat[i]; !taken && i == 0 {
					b.throwPillow(true)
				}
			}
		case "owner-watch":
			if _, taken := bySeat[i]; !taken && i == r.Seats-1 {
				b.throwPillow(false)
			}
		}
		b.Restore()

		if _, ok := bySeat[i]; ok {
			b.seatShadow(u, v, s, r.ID)
		}
	}

	for _, i := range order {
		drawSeat(i)
	}

	// 3. Flat floor props that always stay behind characters.
	if r.ID == "news" {
		b.newspaper(x+w*.43, y+22*s, s)
	}
}

// midTableThreshold returns the seat-Y split above which a zone's central/foreground table layers over back seats.
// Returns (0, false) for zones without an overlapping foreground table.
func midTableThreshold(r Room) (float32, bool) {
	s := r.scale()
	switch r.ID {
	case "help":
		return r.Base + 3*s, true
	case "chat":
		return r.Base + 5*s, true
	case "skills":
		return r.Base + 4*s, true
	case "roast":
		return r.Base + 20*s, true
	default:
		return 0, false
	}
}

// furnishTable draws a zone's central or foreground table so table.Render can layer it cleanly between back and front Muses.
func (b brush) furnishTable(r Room) {
	x, y := r.W/2, r.Base
	w := r.Step * float32(r.Seats)
	s := r.scale()
	switch r.ID {
	case "help":
		b.roundTeaTable(x, y+15*s, min(w*.22, 42)*s, s)
	case "chat":
		b.lowTeaTray(x, y+15*s, 25*s, s)
	case "skills":
		b.readingSideTable(x, y+13*s, 25*s, s)
	case "roast":
		b.ovalCoffeeTable(x-12*s, y+21*s, min(w*.27, 58)*s, s)
	}
}

// rug anchors EVERY zone with its own tactile, desaturated-warm woven rug or mat so no zone floats on bare wood.
func (b brush) rug(r Room) {
	s := r.scale()
	x, y := r.W/2, r.Base+8*s
	rx := min(x-4, r.Step*float32(r.Seats)/2+16*s)
	switch r.ID {
	case "general":
		// Warm woven hemp-and-terracotta café bar runner grounding the oak counter & stools.
		ry := float32(31) * s
		y += 2 * s
		base := b.tone(0xe5d7be, 0x332d25)
		stripe := b.tone(0xb57557, 0x6e4736)
		trim := b.tone(0x4c7363, 0x2c473c)
		b.contactShadow(x, y+2, rx*1.04, ry*1.06)
		b.box(x-rx, y-ry, rx*2, ry*2, 6, base)
		b.lineAlpha(x-rx+6, y-ry+5, x+rx-6, y-ry+5, 2.2, stripe, .72)
		b.lineAlpha(x-rx+6, y+ry-5, x+rx-6, y+ry-5, 2.2, stripe, .72)
		b.lineAlpha(x-rx+10, y+ry-9, x+rx-10, y+ry-9, 1.1, trim, .55)
	case "roast":
		// Woven cream-and-forest living room rug with subtle honey-gold diamond weave.
		ry := float32(32) * s
		y += 5 * s
		base := b.tone(0xefe8d8, 0x2c3631)
		border := b.tone(0x497463, 0x3b5c4f)
		fringe := b.tone(0xd8ccb4, 0x46524c)
		b.contactShadow(x, y+2, rx*1.04, ry*1.08)
		for _, side := range []float32{-1, 1} {
			for j := range 10 {
				v := y - ry + 5 + float32(j)*(ry*2-10)/9
				b.line(x+side*(rx-2), v, x+side*(rx+5), v, 1.3, fringe)
			}
		}
		b.box(x-rx, y-ry, rx*2, ry*2, 5, base)
		b.strokeBox(x-rx+5, y-ry+4, rx*2-10, ry*2-8, 3, 1.8, border)
		for j := range max(2, int(rx/22)) {
			u := x - rx + 18 + float32(j)*((rx*2-36)/max(1, float32(max(2, int(rx/22))-1)))
			b.Save().Translate(u, y+ry-9).Scale(1, .55).Rotate(math.Pi / 4)
			b.box(-3.2, -3.2, 6.4, 6.4, .6, b.tone(0xd6a74c, 0x8e723d))
			b.Restore()
		}
	case "tech":
		// Grounded slate-teal woven studio floor mat under the walnut workbench & swivel chairs.
		ry := float32(31) * s
		y += 2 * s
		base := b.tone(0x526a72, 0x223036)
		inner := b.tone(0x607a82, 0x293a40)
		trim := b.tone(0xd9e1df, 0x5c757a)
		b.contactShadow(x, y+2, rx*1.04, ry*1.06)
		b.box(x-rx, y-ry, rx*2, ry*2, 6, base)
		b.strokeBox(x-rx+4.5, y-ry+4, rx*2-9, ry*2-8, 4, 1.2, trim)
		b.box(x-rx+7, y-ry+6.5, rx*2-14, ry*2-13, 2.5, inner)
	case "skills":
		// Rich sage-green woven library rug so the warm oat-linen armchairs pop clearly.
		ry := float32(36) * s
		y += 3 * s
		base := b.tone(0x5a7e70, 0x273a34)
		inner := b.tone(0x6c9082, 0x30473f)
		trim := b.tone(0xeae2ce, 0x6b7c74)
		b.contactShadow(x, y+2, rx*1.04, ry*1.06)
		b.box(x-rx, y-ry, rx*2, ry*2, 7, base)
		b.strokeBox(x-rx+4.5, y-ry+4, rx*2-9, ry*2-8, 4.5, 1.4, trim)
		b.box(x-rx+7, y-ry+6.5, rx*2-14, ry*2-13, 3, inner)
	case "help":
		// Round woven warm-jute rug with subtle terracotta & cream ring.
		ry := float32(43) * s
		y += 2 * s
		b.contactShadow(x, y+2, rx*1.04, ry*1.05)
		b.oval(x, y, rx, ry, b.tone(0xb99c79, 0x3b342a))
		b.oval(x, y, rx-4, ry-3, b.tone(0xd5be9c, 0x473f33))
		b.oval(x, y, rx-9, ry-6.5, b.tone(0xb57558, 0x5c3e32))
		b.oval(x, y, rx-12, ry-8.5, b.tone(0xe4d5bc, 0x4f4639))
	case "owner-watch":
		// Oval braided honey-and-sage courtyard mat grounding the bench, telescope & planter.
		ry := float32(30) * s
		y += 3 * s
		b.contactShadow(x, y+2, rx*1.04, ry*1.06)
		b.oval(x, y, rx, ry, b.tone(0x5d7e6e, 0x273b33))
		b.oval(x, y, rx-4, ry-3, b.tone(0xe7dcc6, 0x3e3a32))
		b.oval(x, y, rx-8, ry-5.5, b.tone(0xdacbb0, 0x35322b))
	case "news":
		// Warm cream-and-olive woven café mat grounding the bulletin board & bistro chairs.
		ry := float32(31) * s
		y += 3 * s
		base := b.tone(0xe3d8c2, 0x2f2e27)
		border := b.tone(0x6e8468, 0x3b4a3a)
		accent := b.tone(0xc98856, 0x735036)
		b.contactShadow(x, y+2, rx*1.04, ry*1.06)
		b.box(x-rx, y-ry, rx*2, ry*2, 6, base)
		b.strokeBox(x-rx+4.5, y-ry+4, rx*2-9, ry*2-8, 3.5, 1.5, border)
		for _, side := range []float32{-1, 1} {
			b.lineAlpha(x+side*(rx-12), y-ry+8, x+side*(rx-12), y+ry-8, 1.8, accent, .65)
		}
	case "chat":
		// Round woven cream-tatami mat with deep forest cloth hem.
		ry := float32(42) * s
		y += 3 * s
		b.contactShadow(x, y+2, rx*1.05, ry*1.06)
		b.oval(x, y+1.5, rx, ry, b.tone(0x31594a, 0x20382f))
		b.oval(x, y, rx, ry, b.tone(0x436f5e, 0x2a483d))
		b.oval(x, y, rx-6, ry-4, b.tone(0xebe3cf, 0x3b3a33))
		b.oval(x, y, rx-9, ry-6, b.tone(0xe0d6be, 0x32312b))
		for k := -3; k <= 3; k++ {
			ly := y + float32(k)*8*s
			lw := rx * .74 * float32(math.Sqrt(max(0, 1-float64(k*k)/18)))
			b.lineAlpha(x-lw, ly, x+lw, ly, .8, b.tone(0xb3a58a, 0x25241f), .40)
		}
	}
}

func (b brush) oakCommunalCounter(x, y, w, s float32) {
	b.shadow(x, y+30*s, w*.52, 8*s)
	leg := b.tone(0x6e4d34, 0x38281c)
	for _, side := range []float32{-1, 1} {
		u := x + side*(w/2-9*s)
		b.box(u-2.8*s, y, 5.6*s, 32*s, 1.5*s, leg)
	}
	b.box(x-w/2+10*s, y+21*s, w-20*s, 3.2*s, 1*s, b.tone(0x8e6746, 0x4c3728))
	b.fade(x-w/2+5*s, y, w-10*s, 13*s, 2*s, b.tone(0xb88f62, 0x523e2d), b.tone(0x987049, 0x423123))
	b.slab(x-w/2-4*s, y-7*s, w+8*s, 7.5*s, 5*s, 2.5*s,
		b.tone(0xe4c89e, 0x735941), b.tone(0xc9a678, 0x5c4532), b.tone(0x7f5b3c, 0x38281c))
	if w >= 145*s {
		b.cup(x+w*.32, y-5*s, .84*s, 0xf7f2e6)
		b.steam(x+w*.32, y-14*s, .74*s)
	}
	if w >= 180*s {
		kx, ky := x-w*.42, y-6*s
		b.contactShadow(kx, ky+1, 7*s, 2*s)
		b.fadeH(kx-5*s, ky-9*s, 10*s, 9*s, 2.5*s, b.tone(0x46524d, 0x323c38), b.tone(0x252d2a, 0x1a201d))
		b.dot(kx, ky-10*s, 2*s, b.tone(0xb5864c, 0x6b5034))
		b.SetStrokeColor(core.RGB(b.tone(0x2f3834, 0x202724))).SetLineWidth(1.5*s).BeginPath().
			MoveTo(kx+5*s, ky-3*s).QuadTo(kx+9*s, ky-5*s, kx+9.5*s, ky-9*s).Stroke()
	}
}

func (b brush) barStool(seatColor uint32, h float32) {
	b.contactShadow(0, h+2, 16, 4.5)
	legDark := b.tone(0x63442e, 0x33241a)
	legHi := b.tone(0xa27852, 0x57402e)
	for _, side := range []float32{-1, 1} {
		b.line(side*7.5, 3, side*10.5, h, 3.2, legDark)
		b.line(side*7.2, 4, side*10.0, h-1, 1.0, legHi)
	}
	b.line(-9, h*.62, 9, h*.62, 2.0, b.tone(0xa6804b, 0x634d30))
	b.oval(0, 3.5, 14, 5.8, legDark)
	b.oval(0, 1.5, 13.5, 5.5, mixRGB(seatColor, 0x3b3228, .22))
	b.oval(0, -.2, 13.2, 5.3, seatColor)
	b.ovalAlpha(-2, -1.5, 8, 2.6, 0xfffdf6, b.toneAlpha(.35, .14))
}

func (b brush) sofa(x, y, w, s float32) {
	b.shadow(x, y+18*s, w*.54, 9*s)
	for _, side := range []float32{-1, 1} {
		u := x + side*(w/2-10*s)
		b.line(u, y+8*s, u+side*2*s, y+20*s, 4.2*s, b.tone(0x62432c, 0x332318))
	}
	b.box(x-w/2+3*s, y+6*s, w-6*s, 5.5*s, 2*s, b.tone(0x825b3c, 0x402d20))

	velvetHi := b.tone(0x477d6a, 0x2f5447)
	velvetMid := b.tone(0x316050, 0x224036)
	velvetDeep := b.tone(0x214539, 0x162c25)

	b.box(x-w/2, y-31*s, w, 39*s, 10*s, velvetDeep)
	cushions := 3
	if w < 110*s {
		cushions = 2
	}
	for j := range cushions {
		cw := (w - 14*s) / float32(cushions)
		cx := x - w/2 + 7*s + float32(j)*cw
		b.fade(cx+1.5*s, y-30*s, cw-3*s, 28*s, 7.5*s, velvetHi, velvetMid)
		b.lineAlpha(cx+5*s, y-28*s, cx+cw-5*s, y-28*s, 1.2*s, 0x9ec4b5, b.toneAlpha(.34, .16))
		b.dot(cx+cw/2, y-17*s, 1.5*s, velvetDeep)
		b.fade(cx+1*s, y-4*s, cw-2*s, 12*s, 4.5*s, velvetHi, velvetMid)
	}
	for _, side := range []float32{-1, 1} {
		ax := x + side*(w/2-2*s)
		b.box(ax-6.5*s, y-14*s, 13*s, 23*s, 5*s, velvetDeep)
		b.fade(ax-5.5*s, y-15*s, 11*s, 19*s, 4.5*s, velvetHi, velvetMid)
		b.ovalAlpha(ax, y-12*s, 4.5*s, 2.2*s, 0x9ec4b5, b.toneAlpha(.28, .12))
	}
}

func (b brush) accentArmchair() {
	b.contactShadow(0, 12, 18, 5)
	for _, u := range []float32{-10, 10} {
		b.line(u, 4, u*1.12, 12, 3.2, b.tone(0x5e402b, 0x332318))
	}
	shell := b.tone(0x9a6049, 0x593a2e)
	hi := b.tone(0xd9997b, 0x8a5f4c)
	mid := b.tone(0xbf7d60, 0x724c3c)
	b.box(-16, -24, 32, 31, 9, shell)
	b.fade(-14.5, -23, 29, 27, 8, hi, mid)
	b.box(-13, -2, 26, 8, 3.5, hi)
	for _, u := range []float32{-14, 14} {
		b.box(u-3, -10, 6, 17, 3, mid)
	}
	b.dot(0, -14, 1.4, shell)
}

func (b brush) tuftedPouf() {
	b.contactShadow(0, 8, 17, 5.5)
	base := b.tone(0xd9a448, 0x856632)
	shade := b.tone(0xa87a2f, 0x5c4622)
	b.oval(0, 4, 14.5, 6.5, shade)
	b.box(-14.5, -2, 29, 6.5, 3, shade)
	b.oval(0, -1.5, 14.5, 6.5, base)
	b.ovalAlpha(-2, -3, 8.5, 3.2, 0xfff5d6, b.toneAlpha(.36, .14))
	b.dot(0, -1.5, 1.4, shade)
}

func (b brush) throwPillow(warmAccent bool) {
	b.Save().Translate(0, -8).Rotate(.16)
	base := b.tone(0xf2ead6, 0x9e9788)
	shade := b.tone(0xd4c8b0, 0x726d62)
	stitch := b.tone(0x4b7766, 0x35574a)
	if warmAccent {
		base = b.tone(0xf2d47e, 0xa88d48)
		shade = b.tone(0xcfa84c, 0x7c6530)
		stitch = b.tone(0x9a5c3f, 0x6c3e2b)
	}
	b.box(-9.5, -9, 19, 18, 4.5, shade)
	b.box(-9, -9.5, 18, 17, 4.5, base)
	b.Save().Rotate(math.Pi / 4)
	b.strokeBox(-4, -4, 8, 8, .8, 1.2, stitch)
	b.Restore().Restore()
}

func (b brush) ovalCoffeeTable(x, y, rx, s float32) {
	ry := 10.0 * s
	b.shadow(x, y+13*s, rx*1.08, 7*s)
	for _, side := range []float32{-1, 1} {
		b.line(x+side*rx*.52, y+2*s, x+side*rx*.62, y+13*s, 3.2*s, b.tone(0x5e402b, 0x2f2016))
	}
	b.oval(x, y+3.5*s, rx, ry, b.tone(0x6b4931, 0x36261b))
	b.oval(x, y+1.2*s, rx, ry, b.tone(0x9c714c, 0x4f3a29))
	b.oval(x, y, rx, ry, b.tone(0xd0ac7e, 0x674e38))
	b.ovalAlpha(x-rx*.12, y-ry*.22, rx*.62, ry*.42, 0xfdf8ec, b.toneAlpha(.26, .08))
	b.cup(x-rx*.44, y+1*s, .78*s, 0xf6f1e4)
	b.cup(x+rx*.46, y+2.5*s, .78*s, 0x609280)
	if rx > 34*s {
		b.oval(x, y+1*s, 9.5*s, 3.8*s, b.tone(0xf6f2e8, 0xb8b2a4))
		b.oval(x, y+.5*s, 7.2*s, 2.4*s, b.tone(0xe2d9c6, 0x8e887c))
		b.dot(x-2.4*s, y-.8*s, 2.5*s, b.tone(0xe0a44e, 0xa87a3d))
		b.dot(x+2.4*s, y-1.1*s, 2.4*s, b.tone(0xebb960, 0xb28b49))
	}
}

func (b brush) studioDesk(x, y, w, s float32) {
	b.shadow(x, y+16*s, w*.52, 8*s)
	for _, side := range []float32{-1, 1} {
		u := x + side*(w/2-8*s)
		b.box(u-2.5*s, y-22*s, 5*s, 38*s, 1.5*s, b.tone(0x3a454a, 0x21292c))
	}
	b.slab(x-w/2, y-28*s, w, 6*s, 4*s, 2*s,
		b.tone(0xd0ab7e, 0x644b37), b.tone(0xb68e62, 0x4f3b2b), b.tone(0x6e4d34, 0x2e2118))

	for i := range 2 {
		mx := x + w*(float32(i)*.33-.21)
		mw := w * .28
		mh := 31 * s
		b.box(mx-mw*.34, y-26.5*s, mw*.68, 3.2*s, 1*s, b.tone(0x3a474c, 0x222b2e))
		b.box(mx-2.2*s, y-54*s, 4.4*s, 27*s, 1*s, b.tone(0x6a7478, 0x3b4448))
		b.box(mx-8*s, y-28.5*s, 16*s, 2.5*s, 1*s, b.tone(0x525c61, 0x2e363a))
		b.box(mx-mw/2, y-53*s-mh, mw, mh, 3.2*s, b.tone(0x2d373c, 0x1a2226))
		b.fade(mx-mw/2+2.5*s, y-53*s-mh+2.5*s, mw-5*s, mh-5.5*s, 1.5*s, 0x1a2d33, 0x203b3e)
		for j := range 4 {
			lx := mx - mw/2 + 6*s + float32(j%2)*3*s
			ly := y - 53*s - mh + 7*s + float32(j)*4.8*s
			lw := mw * (.22 + float32((j+2*i)%3)*.16)
			b.line(lx, ly, lx+lw, ly, 1.4*s, at([]uint32{0x7bd1b2, 0xebc068, 0x89bfd9, 0xdf8c76}, j+i))
		}
		if b.dark {
			b.pool(mx, y-54*s, mw*.75, 40*s, 0x7fd4c9, .18)
		}
	}
	sx := x + w*.36
	b.box(sx-8.5*s, y-64*s, 17*s, 36*s, 2.5*s, b.tone(0x364247, 0x222b2f))
	for j := range 3 {
		v := y - 60*s + float32(j)*10*s
		b.box(sx-6*s, v, 12*s, 7*s, 1.2*s, b.tone(0x47555b, 0x2e393e))
		b.dot(sx-2.8*s, v+3.5*s, 1.2*s, 0x6cd6a6)
		b.dot(sx+2.8*s, v+3.5*s, 1.2*s, 0xe8b552)
	}
}

func (b brush) swivelChair() {
	b.contactShadow(0, 17, 15, 4.5)
	base := b.tone(0x3b4449, 0x22292d)
	b.line(0, 2, 0, 15, 3.2, base)
	b.line(-10, 15, 10, 15, 2.2, base)
	b.dot(-10, 16.5, 2.0, 0x252c30)
	b.dot(10, 16.5, 2.0, 0x252c30)
	b.box(-12.5, -24, 25, 29, 7, b.tone(0x334954, 0x213138))
	b.fade(-11, -23, 22, 25, 6, b.tone(0x5c7f90, 0x3b5460), b.tone(0x405f6e, 0x293d47))
	b.box(-14, -2, 28, 7.5, 3.5, b.tone(0x37505c, 0x253740))
	b.box(-13, -3, 26, 6, 3, b.tone(0x638798, 0x3e5966))
	for _, u := range []float32{-14, 14} {
		b.box(u-1.8, -8, 3.6, 11, 1.5, base)
	}
}

func (b brush) clubChair() {
	b.contactShadow(0, 12, 18, 5)
	for _, u := range []float32{-10, 10} {
		b.box(u-2, 4, 4, 8, 1.5, b.tone(0x684932, 0x38281c))
	}
	shell := b.tone(0xb59876, 0x5c4c3b)
	hi := b.tone(0xead9bd, 0x8a7863)
	mid := b.tone(0xd2bc9a, 0x736350)
	b.box(-16, -24, 32, 32, 9, shell)
	b.fade(-14.5, -23, 29, 28, 8, hi, mid)
	b.box(-13, -2, 26, 8, 3.5, hi)
	for _, u := range []float32{-14, 14} {
		b.box(u-3, -10, 6, 17, 3, b.tone(0xdecba9, 0x7e6d59))
	}
	b.dot(0, -14, 1.4, shell)
}

func (b brush) readingSideTable(x, y, rx, s float32) {
	ry := rx * .46
	b.shadow(x, y+11*s, rx*1.04, ry*.8)
	b.oval(x, y+10*s, rx*.36, 3.5*s, b.tone(0x6e4d34, 0x39291d))
	b.box(x-2.8*s, y+1*s, 5.6*s, 9*s, 1.2*s, b.tone(0x846043, 0x453325))
	b.oval(x, y+3*s, rx, ry, b.tone(0x7c593c, 0x3e2d20))
	b.oval(x, y, rx, ry, b.tone(0xdfc399, 0x715841))
	b.ovalAlpha(x-rx*.12, y-ry*.2, rx*.55, ry*.42, 0xfffcf2, b.toneAlpha(.26, .09))
	b.Save().Translate(x-rx*.18, y+1*s).Scale(.68*s, .68*s)
	b.stack(0, 0)
	b.Restore()
	b.cup(x+rx*.40, y+1*s, .70*s, 0xf7f2e5)
}

func (b brush) readingLamp(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.contactShadow(0, 17, 11, 3.2)
	b.oval(0, 16, 8.5, 2.8, b.tone(0x947341, 0x564328))
	b.line(0, 15, 0, -52, 2.4, b.tone(0xbe9852, 0x785f36))
	b.pool(0, -34, 64, 72, 0xffd578, b.toneAlpha(.22, .36))
	b.pool(0, -45, 28, 26, 0xfff2bc, b.toneAlpha(.30, .48))
	b.SetFillColor(core.RGB(b.tone(0xf6e8c8, 0xcab995))).BeginPath().
		MoveTo(-10, -64).LineTo(10, -64).LineTo(17, -45).LineTo(-17, -45).ClosePath().Fill()
	for j := -2; j <= 2; j++ {
		b.lineAlpha(float32(j)*4, -63, float32(j)*6.8, -46, 1.0, b.tone(0xc7b086, 0x8d7a58), .6)
	}
	b.oval(0, -45, 17, 2.6, b.tone(0xffefb8, 0xffe092))
	b.Restore()
}

func (b brush) stack(x, y float32) {
	b.contactShadow(x, y+1, 16, 4)
	books := []uint32{0x315f4e, 0xb96a4e, 0xd8a64c}
	for i, c := range books {
		if b.dark {
			c = mixRGB(c, 0x19201c, .30)
		}
		u := x + float32(i%2)*2.5 - 1
		b.box(u-12, y-5, 24, 5.5, 1.5, c)
		b.box(u-9, y-3.6, 19, 2.4, .8, b.tone(0xf8f2e2, 0xc8c0ae))
		y -= 5.5
	}
}

func (b brush) roundTeaTable(x, y, r, s float32) {
	ry := r * .46
	b.shadow(x, y+17*s, r*1.04, ry*.85)
	b.oval(x, y+16*s, r*.36, 4.5*s, b.tone(0x6e4d34, 0x39291d))
	b.box(x-3.5*s, y+2*s, 7*s, 14*s, 1.5*s, b.tone(0x846043, 0x453325))
	b.oval(x, y+4*s, r, ry, b.tone(0x7c593c, 0x3e2d20))
	b.oval(x, y+1.5*s, r, ry, b.tone(0xbe986a, 0x5c4734))
	b.oval(x, y, r, ry, b.tone(0xdfc297, 0x715841))
	b.ovalAlpha(x-r*.12, y-ry*.22, r*.62, ry*.48, 0xfffcf2, b.toneAlpha(.26, .09))
	b.oval(x, y+1*s, 9.5*s, 4*s, b.tone(0xb59062, 0x57442f))
	b.contactShadow(x, y+1*s, 8*s, 3*s)
	b.oval(x, y-3.5*s, 6.5*s, 5*s, b.tone(0x326553, 0x26483c))
	b.oval(x-1.5*s, y-5*s, 3.2*s, 1.8*s, b.tone(0x558d79, 0x3a6454))
	b.dot(x, y-8.5*s, 1.8*s, b.tone(0xcfa14c, 0x8f713e))
	b.steam(x+1*s, y-12*s, .72*s)
	b.cup(x-r*.48, y+2*s, .78*s, 0xf7f2e5)
	b.cup(x+r*.46, y+3*s, .76*s, 0xebc26c)
	b.oval(x+r*.06, y+7.5*s, 7.5*s, 2.8*s, b.tone(0xf6f1e6, 0xb8b2a4))
	b.dot(x+r*.02, y+6.8*s, 1.9*s, b.tone(0xdfa24e, 0xa87a3d))
	b.dot(x+r*.11, y+7.1*s, 1.8*s, b.tone(0xebb960, 0xb28b49))
}

func (b brush) paperLantern(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.contactShadow(0, 14, 12, 3.5)
	for _, dx := range []float32{-6, 0, 6} {
		b.line(0, -18, dx, 14, 1.6, b.tone(0x6b4d36, 0x3b2c20))
	}
	b.pool(0, -30, 64, 68, 0xffd272, b.toneAlpha(.24, .40))
	b.pool(0, -32, 26, 26, 0xfff3c0, b.toneAlpha(.34, .56))
	b.box(-4.5, -48, 9, 32, 2, b.tone(0x755339, 0x453224))
	b.oval(0, -32, 13, 14, b.tone(0xf8ebd0, 0xdfcb9c))
	b.pool(0, -32, 10, 11, 0xfffbe6, b.toneAlpha(.75, .90))
	for j := range 3 {
		v := float32(-39 + j*7)
		b.lineAlpha(-11, v, 11, v, .8, b.tone(0xc7ad7e, 0x9b8359), .55)
	}
	b.Restore()
}

func (b brush) telescope(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.contactShadow(0, 18, 15, 4)
	for _, u := range []float32{-13, 0, 13} {
		b.line(0, -24, u, 17, 2.4, b.tone(0x6e4e36, 0x3b2a1e))
	}
	b.Save().Translate(0, -26).Rotate(-.38)
	b.box(-24, -2.5, 48, 5, 1.5, b.tone(0x36444b, 0x222c31))
	b.fade(-19, -5.5, 34, 11, 2.8, b.tone(0xdeb96c, 0x8f7546), b.tone(0xa27b3f, 0x5c4729))
	b.box(-23, -7, 5.5, 14, 2, b.tone(0x2e3b42, 0x1b2429))
	b.box(13, -6, 4.5, 12, 1.5, b.tone(0x2e3b42, 0x1b2429))
	b.dot(0, 2, 3.8, b.tone(0x453b31, 0x2b241d))
	b.dot(0, 2, 1.8, b.tone(0xdfb860, 0x987c45))
	b.Restore()
	b.Restore()
}

func (b brush) galleryBench(x, y, w, s float32) {
	b.shadow(x, y+17*s, w*.52, 7*s)
	post := b.tone(0x6f4f36, 0x3a2a1e)
	for _, side := range []float32{-1, 1} {
		u := x + side*(w/2-6*s)
		b.box(u-2.5*s, y-28*s, 5*s, 46*s, 1.8*s, post)
	}
	for j := range max(4, int(w/(13*s))-1) {
		sx := x - w/2 + 12*s + float32(j)*13*s
		if sx < x+w/2-12*s {
			b.box(sx, y-24*s, 7*s, 22*s, 1*s, b.tone(0xa88058, 0x54402e))
		}
	}
	b.slab(x-w/2, y-28*s, w, 4.5*s, 3*s, 1.5*s, b.tone(0xdab98d, 0x68503a), b.tone(0xc09b6e, 0x523e2c), post)
	b.slab(x-w/2, y+2*s, w, 4*s, 3.5*s, 1.5*s, b.tone(0xdab98d, 0x68503a), b.tone(0xc09b6e, 0x523e2c), post)
	b.fade(x-w/2+2*s, y-4.5*s, w-4*s, 8.5*s, 3.5*s, b.tone(0x639480, 0x3b5d4f), b.tone(0x43705f, 0x284338))
}

func (b brush) bulletinBoard(x, y, w, s float32) {
	b.shadow(x, y+55*s, w*.48, 7*s)
	for _, side := range []float32{-1, 1} {
		u := x + side*w*.39
		b.box(u-2.8*s, y-24*s, 5.6*s, 79*s, 2*s, b.tone(0x63452e, 0x34251a))
	}
	b.box(x-w/2-2*s, y-46*s, w+4*s, 48*s, 4*s, b.tone(0x6e4d34, 0x38281c))
	b.box(x-w/2, y-44*s, w, 44*s, 3*s, b.tone(0xbe9464, 0x5d4834))
	b.box(x-w/2+3.5*s, y-40.5*s, w-7*s, 37*s, 1.5*s, b.tone(0xd2b58c, 0x4b3d2e))
	papers := []uint32{0xfbf6ea, 0xe7f0ea, 0xf8ebe0, 0xf3f0e2}
	for j := range 4 {
		px := x + w*(float32(j)*.22-.33)
		py := y - 22*s + float32(j%2)*3.5*s
		b.Save().Translate(px, py).Rotate(float32(j%2)*.14 - .07)
		pw := w * .17
		ph := 23 * s
		c := papers[j]
		if b.dark {
			c = mixRGB(c, 0x242c28, .28)
		}
		b.boxAlpha(-pw/2+1, -ph/2+1.5, pw, ph, 1, 0x2b221a, .18)
		b.box(-pw/2, -ph/2, pw, ph, 1, c)
		b.box(-pw*.36, -ph*.34, pw*.72, 2.4*s, .5, b.tone(at([]uint32{0x285a49, 0xbd6b4e, 0x4b6a7c, 0xcfa044}, j), 0x467362))
		for k := range 3 {
			v := float32(k)*3.8*s - 1*s
			b.lineAlpha(-pw*.36, v, pw*.34, v, 1.0*s, b.tone(0x7c7468, 0x565249), .7)
		}
		b.dot(0, -ph*.44, 1.8*s, b.tone(0xcf6748, 0xa8553d))
		b.Restore()
	}
}

func (b brush) cafeChair() {
	b.contactShadow(0, 15, 13, 4)
	leg := b.tone(0x6e4e36, 0x3b2b1f)
	for _, side := range []float32{-1, 1} {
		b.line(side*9, 0, side*11, 14, 2.4, leg)
		b.line(side*10, -19, side*10, 1, 2.3, leg)
	}
	b.slab(-13, -19, 26, 4.5, 3, 1.5, b.tone(0xdfc399, 0x6f573f), b.tone(0xc5a276, 0x574330), leg)
	b.slab(-13, -2, 26, 4.5, 3, 1.5, b.tone(0xdfc399, 0x6f573f), b.tone(0xc5a276, 0x574330), leg)
}

func (b brush) newspaper(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s).Rotate(.14)
	b.contactShadow(1, 5, 14, 3.5)
	b.box(-13, -4, 26, 12, 1.5, b.tone(0xc9bfa9, 0x666055))
	b.box(-13, -5.5, 26, 12, 1.5, b.tone(0xf7f2e5, 0xcac3b2))
	b.box(-10.5, -3.2, 7.5, 7, .8, b.tone(0x497665, 0x2f5246))
	for i := range 3 {
		v := float32(i)*2.8 - 2.6
		b.lineAlpha(-1, v, 10, v, 1.1, b.tone(0x7c7466, 0x4f4a41), .75)
	}
	b.Restore()
}

func (b brush) floorCushion(i int) {
	c := at([]uint32{0x649480, 0x7696b0, 0xe0c57c, 0xc97c66, 0x9b89a8}, i)
	if b.dark {
		c = mixRGB(c, 0x1a221e, .28)
	}
	b.contactShadow(0, 5.5, 19, 6.5)
	b.oval(0, 1.5, 17, 10, mixRGB(c, 0x2a241d, .32))
	b.oval(0, -1.2, 17, 9.8, c)
	b.ovalAlpha(-2.5, -3.2, 10, 4.8, 0xfffdf5, b.toneAlpha(.30, .12))
	b.dot(0, -1, 1.6, mixRGB(c, 0x2a241d, .35))
}

func (b brush) lowTeaTray(x, y, rx, s float32) {
	ry := rx * .46
	b.shadow(x, y+7*s, rx*1.08, ry*.8)
	b.oval(x, y+3*s, rx, ry, b.tone(0x6e4e36, 0x39291e))
	b.oval(x, y, rx, ry, b.tone(0xcda97c, 0x644d38))
	b.oval(x, y, rx-3*s, ry-2*s, b.tone(0xdfc196, 0x715841))
	b.cup(x-rx*.36, y+.5*s, .74*s, 0xf7f2e5)
	b.cup(x+rx*.32, y+2*s, .72*s, 0x6e9c89)
}

func (b brush) sleepingCat(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.contactShadow(0, 3.5, 25, 6)
	b.oval(0, 1.5, 23, 6.5, b.tone(0x366050, 0x213b31))
	b.oval(0, 0, 23, 6.0, b.tone(0x568976, 0x35574a))
	coat := b.tone(0xdf9e5a, 0x9b6e42)
	creamFur := b.tone(0xf6e0be, 0xb8a388)
	stripe := b.tone(0xb57236, 0x744a26)
	b.oval(1, -5, 16, 8.2, coat)
	for i := range 3 {
		u := float32(-2) + float32(i)*4.2
		b.line(u, -11.8, u+1.5, -8.2, 1.6, stripe)
	}
	b.SetLineWidth(4.2).SetStrokeColor(core.RGB(creamFur)).BeginPath().
		MoveTo(13, -4).QuadTo(16, 2.5, -2, 1.2).Stroke()
	for _, ex := range []float32{-15, -6} {
		b.SetFillColor(core.RGB(stripe)).BeginPath().
			MoveTo(ex-3.2, -10).LineTo(ex, -17.5).LineTo(ex+3.2, -10).ClosePath().Fill()
	}
	b.oval(-10.5, -7.2, 9, 6.8, creamFur)
	b.oval(-10.5, -9, 7.5, 4.2, coat)
	b.SetStrokeColor(core.RGB(0x4b3628)).SetLineWidth(1.2)
	b.BeginPath().MoveTo(-14.5, -7).QuadTo(-13, -5.8, -11.5, -7).Stroke()
	b.BeginPath().MoveTo(-9.5, -7).QuadTo(-8, -5.8, -6.5, -7).Stroke()
	b.dot(-10.5, -5.2, 1.1, 0xc47662)
	b.Restore()
}

func (b brush) yarnBall(x, y, s float32) {
	b.Save().Translate(x, y).Scale(s, s)
	b.contactShadow(0, 4, 11, 3.5)
	c := b.tone(0xc26e54, 0x7e4838)
	hi := b.tone(0xde9278, 0x9c6352)
	b.SetLineWidth(1.5).SetStrokeColor(core.RGB(c)).BeginPath().
		MoveTo(3, 1).CubicTo(12, 10, 17, -4, 24, 3).Stroke()
	b.dot(0, -1, 7.2, c)
	b.dot(-1, -2, 5.5, hi)
	for i := range 3 {
		u := float32(-4) + float32(i)*2.6
		b.lineAlpha(u, -5.5, u+3.2, 1.5, 1.1, 0xf2d3c4, .6)
	}
	b.Restore()
}
