package main

import (
	"math"

	"github.com/nsgo-dev/nsgo/core"
)

// Draw the furniture back to front on the common floor. Only the moving
// heads and the interactive labels need separate views.
func (b brush) furnish(r Room, seats []Seat) {
	x, y := r.W/2, r.Base
	w := r.Step * float32(r.Seats)
	b.rug(r)
	b.shadow(x, y+13, w*.61, 24)
	switch r.ID {
	case "general":
		b.counter(x, y-34, w)
	case "roast":
		b.sofa(x, y, w, 0xe28055, 0x9d3d35)
	case "tech":
		b.studio(x, y, w)
	case "skills":
		b.readingLamp(x+w*.34, y-16)
	case "help":
		b.lantern(x+w*.3, y-29)
	case "owner-watch":
		b.telescope(x-w*.29, y-35)
		b.plant(x+w*.32, y-21, 1.05)
		b.bench(x, y, w)
	case "news":
		b.bulletin(x, y-44, w*.8)
	case "chat":
		b.cat(x+w*.16, y-77)
		b.yarn(x-w*.24, y-77)
	}
	for i := range r.Seats {
		u, v := r.Seat(i)
		b.Save().Translate(u, v).Scale(r.scale(), r.scale())
		switch r.ID {
		case "general":
			b.stool(0xbb4c33, 30)
		case "tech":
			b.office()
		case "help":
			b.stool(0x539182, 18)
		case "news":
			b.folding()
		case "skills":
			b.armchair()
		case "chat":
			b.beanbag(i)
		case "roast", "owner-watch":
			pillow := true
			for _, s := range seats {
				if s.Seat == i {
					pillow = false
				}
			}
			if pillow && (i == 0 || i == r.Seats-1) {
				b.pillow()
			}
		}
		b.Restore()
	}
	for _, s := range seats {
		u, v := r.Seat(s.Seat)
		b.body(u, v, r.scale(), s.Look, r.ID)
	}
	switch r.ID {
	case "help":
		b.teaTable(x, y+31, min(w*.27, 61), true)
	case "roast":
		b.teaTable(x, y+25, min(w*.29, 68), false)
	case "skills":
		b.stack(x-w*.24, y+37)
	case "chat":
		b.teaTable(x-w*.19, y+28, 31, false)
	case "news":
		b.paper(x+w*.33, y+29)
	}
}

func (b brush) rug(r Room) {
	x, y := r.W/2, r.Base+15
	rx := min(x-8, r.Step*float32(r.Seats)/2+10)
	ry := float32(54)
	switch r.ID {
	case "roast", "skills":
		// Short woven runners leave floorboards visible between groups.
		base, trim := b.tone(0x60968c, 0x345654), b.tone(0xffdb9c, 0xd99a68)
		if r.ID == "skills" {
			base = b.tone(0xd78d47, 0x955238)
		}
		if r.ID == "roast" {
			y += 8
		}
		b.shadow(x, y+12, rx*1.16, 54)
		for _, side := range []float32{-1, 1} {
			for j := range 12 {
				v := y - 32 + float32(j)*6
				b.line(x+side*(rx-4), v, x+side*(rx+5), v, 2, trim)
			}
		}
		b.box(x-rx, y-35, rx*2, 73, 11, base)
		b.box(x-rx+4, y-32, rx*2-8, 66, 8, trim)
		b.box(x-rx+6, y-30, rx*2-12, 62, 6, base)
		for j := range int(rx/9) - 1 {
			u := x - rx + 16 + float32(j)*18
			b.Save().Translate(u, y+23).Scale(1, .6).Rotate(math.Pi / 4)
			b.box(-4, -4, 8, 8, 1, trim)
			b.Restore()
		}
	case "help", "chat":
		outer, inner := b.tone(0xa34a34, 0x6f3532), b.tone(0xdb7952, 0xa35137)
		if r.ID == "chat" {
			outer, inner = b.tone(0x984258, 0x743545), b.tone(0xda8184, 0xa75460)
		}
		b.shadow(x, y+9, rx*1.15, ry*1.14)
		b.oval(x, y+2, rx, ry, outer)
		b.oval(x, y, rx, ry, inner)
		b.oval(x, y, rx-5, ry-3, 0xffd792)
		b.oval(x, y, rx-8, ry-5, outer)
		b.oval(x, y, rx-12, ry-7, inner)
		for i := range 28 {
			theta := float64(i) * math.Pi / 14
			u, v := x+(rx-18)*float32(math.Cos(theta)), y+(ry-12)*float32(math.Sin(theta))
			b.oval(u, v, 2.4, 1.45, 0xffd699)
		}
	}
	b.pool(x, y-10, rx*1.26, 96, 0xffcb72, .39)
}

func (b brush) bench(x, y, w float32) {
	b.shadow(x, y+24, w*.6, 12)
	for _, u := range []float32{x - w/2 + 8, x + w/2 - 8} {
		b.box(u-4, y-42, 8, 67, 3, 0x773e2b)
		b.dot(u, y-42, 6, 0xb76638)
	}
	for j := range int(w/16) - 1 {
		b.box(x-w/2+16+float32(j)*16, y-34, 10, 33, 1, 0x9a532e)
	}
	b.wood(x-w/2, y-37, w, 9)
	b.wood(x-w/2, y+4, w, 10)
	b.box(x-w/2, y-4, w, 12, 5, 0x275953)
	b.fade(x-w/2, y-6, w, 11, 5, 0x84c3a3, 0x459285)
	for _, side := range []float32{-1, 1} {
		b.wood(x+side*w*.48-7, y-13, 14, 7)
	}
}

func (b brush) counter(x, y, w float32) {
	b.box(x-w/2, y, w, 44, 5, 0x693c2b)
	b.fade(x-w/2+3, y+3, w-6, 37, 3, 0x935032, 0xc98245)
	for j := range int(w / 13) {
		u := x - w/2 + 6 + float32(j*13)
		b.line(u, y+6, u, y+38, 1.7, 0x8e4c33)
	}
	b.wood(x-w/2-3, y-8, w+6, 14)
	if w >= 180 {
		b.cup(x+w*.3, y-7, .96, 0xfce2a4)
	}
}

func (b brush) stool(c uint32, h float32) {
	b.shadow(0, h+2, 25, 6)
	for _, side := range []float32{-1, 1} {
		b.line(side*10, 4, side*14, h, 5, 0x633724)
		b.line(side*10-1, 6, side*14-1, h-1, 1.5, 0xe7994e)
	}
	b.line(-12, h*.68, 12, h*.68, 3, 0x764328)
	b.line(-12, h*.68, 12, h*.68, 1, 0xfbc674)
	b.oval(0, 4, 19, 8, 0x663a2d)
	b.oval(0, 2, 19, 8, 0xd48746)
	b.oval(0, 0, 18, 8, c)
	b.oval(0, -1, 15, 5, 0xffca81)
	b.oval(0, -1, 14, 4, c)
}

func (b brush) sofa(x, y, w float32, light, base uint32) {
	for _, u := range []float32{x - w/2 + 9, x + w/2 - 9} {
		b.line(u, y+10, u, y+22, 8, 0x673528)
	}
	b.box(x-w/2, y-38, w, 55, 17, base)
	b.fade(x-w/2+2, y-38, w-4, 38, 15, light, base)
	for j := range 3 {
		u := x - w/2 + float32(j)*w/3
		b.fade(u+2, y-35, w/3-4, 35, 11, light, base)
		b.dot(u+w/6, y-19, 2.4, base)
		b.box(u+1, y-2, w/3-2, 14, 6, light)
		b.line(u+6, y+2, u+w/3-6, y+2, 1.3, 0xffd499)
	}
	for _, side := range []float32{-1, 1} {
		u := x + side*w*.49
		b.box(u-9, y-14, 18, 28, 7, base)
		b.fade(u-8, y-15, 16, 22, 7, light, base)
		b.oval(u, y-11, 8, 5, light)
	}
}
func (b brush) pillow() {
	b.Save().Translate(0, -10).Rotate(.21)
	b.box(-13, -13, 26, 25, 5, 0xdb903b)
	b.box(-12, -13, 24, 23, 5, 0xffd47d)
	b.Save().Rotate(math.Pi / 4)
	b.box(-6, -7, 11, 11, 1, 0xf18f49)
	b.Restore().Restore()
}

func (b brush) studio(x, y, w float32) {
	b.shadow(x, y+18, w*.61, 13)
	for _, side := range []float32{-1, 1} {
		u := x + side*(w/2-7)
		b.box(u-4, y-26, 8, 43, 2, 0x633828)
		b.line(u-2, y-20, u-2, y+15, 1.5, 0xa5633b)
	}
	b.wood(x-w/2, y-32, w, 11)
	for i := range 2 {
		u := x + w*(float32(i)*.34-.22)
		b.box(u-4, y-53, 8, 22, 2, 0x4e4a53)
		b.box(u-w*.15, y-89, w*.3, 46, 5, 0x392e38)
		b.fade(u-w*.15+3, y-86, w*.3-6, 37, 2, 0x254154, 0x27585d)
		b.dot(u, y-46, 1.3, 0x72e3be)
		for j := range 5 {
			sx, sy := u-w*.15+7, y-80+float32(j)*6
			sx += float32(j%2) * 4
			b.line(sx, sy, sx+w*(.06+float32((j+2*i)%3)*.05), sy, 2, at([]uint32{0xffb36d, 0x81e8c2, 0x80c8f1, 0xf18e77}, j+i))
		}
		b.pool(u, y-54, w*.26, 52, 0x61e7e8, .19)
	}
	u := x + w*.36
	b.box(u-w*.069, y-84, w*.14, 52, 4, 0x44323b)
	for j := range 3 {
		v := y - 79 + float32(j)*14
		b.box(u-w*.06, v, w*.12, 12, 2, 0x62505a)
		b.dot(u-w*.025, v+5, 1.7, 0x8ff2b9)
		b.dot(u+w*.025, v+5, 1.7, 0xffac54)
	}
}
func (b brush) office() {
	b.shadow(0, 22, 23, 6)
	b.line(0, 1, 0, 20, 5, 0x343343)
	b.line(-12, 20, 12, 20, 3, 0x454253)
	b.dot(-12, 22, 3, 0x292633)
	b.dot(12, 22, 3, 0x292633)
	b.box(-15, -27, 30, 35, 8, 0x393441)
	b.fade(-13, -26, 26, 30, 8, 0x6994a1, 0x38687b)
	b.box(-19, -2, 38, 10, 4, 0x343c50)
	b.box(-18, -3, 36, 8, 4, 0x6c9da7)
	for _, u := range []float32{-18, 18} {
		b.box(u-2, -9, 5, 15, 2, 0x383442)
	}
}
func (b brush) readingLamp(x, y float32) {
	b.line(x, y+20, x, y-67, 4, 0x683722)
	b.line(x-1, y+20, x-1, y-67, 1.5, 0xffca69)
	b.pool(x, y-56, 95, 96, 0xffb83d, .72)
	b.pool(x, y-62, 47, 40, 0xffec96, .85)
	b.dot(x, y-61, 8, 0xfff5b0)
	b.SetFillColor(core.RGB(0xec9338)).BeginPath().MoveTo(x-13, y-83).LineTo(x+13, y-83).LineTo(x+24, y-59).LineTo(x-24, y-59).ClosePath().Fill()
	for j := -2; j <= 2; j++ {
		b.line(x+float32(j)*5, y-82, x+float32(j)*9, y-60, 2, 0xffb853)
	}
	b.oval(x, y-59, 24, 3.5, 0xffdf86)
	b.dot(x, y-86, 3, 0x733e26)
}
func (b brush) armchair() {
	b.shadow(0, 14, 29, 7)
	for _, u := range []float32{-14, 14} {
		b.box(u-2, 5, 5, 10, 2, 0x643427)
	}
	b.box(-21, -31, 42, 42, 12, 0x733732)
	b.fade(-19, -30, 38, 37, 10, 0xbf6650, 0x823732)
	b.box(-17, -2, 34, 10, 4, 0xd57954)
	for _, u := range []float32{-18, 18} {
		b.box(u-4, -12, 8, 22, 4, 0xe38c59)
	}
	b.dot(0, -19, 2, 0x8e4336)
}
func (b brush) stack(x, y float32) {
	b.shadow(x, y, 27, 6)
	for i, c := range []uint32{0xc95b38, 0x56886b, 0xf3b246} {
		u := x + float32(i%2)*4
		b.box(u-16, y-6, 32, 7, 2, c)
		b.box(u-12, y-4, 26, 3, 1, 0xffde98)
		y -= 7
	}
}

func (b brush) teaTable(x, y, rx float32, round bool) {
	ry := float32(10)
	if round {
		ry = 18
	}
	b.shadow(x, y+17, rx*1.24, 13)
	for _, side := range []float32{-1, 1} {
		b.line(x+rx*.52*side, y, x+rx*.62*side, y+17, 5, 0x743927)
	}
	b.oval(x, y+6, rx, ry, 0x673626)
	b.oval(x, y+3, rx, ry, 0xb15a34)
	b.oval(x, y, rx, ry, 0xffce87)
	b.oval(x, y, rx-3, ry-2, 0xde9554)
	b.cup(x-rx*.5, y, 1, 0xfaf1d9)
	if round && rx <= 39 {
		b.cup(x+rx*.45, y+3, .9, 0x98d7c0)
	}
	if rx > 39 {
		b.cup(x+rx*.5, y+4, 1.05, 0x89d6c6)
		b.oval(x, y+1, 12, 5, 0xffe7b6)
		b.oval(x, y, 10, 3, 0xb56836)
		for j := range 3 {
			b.dot(x+float32(j-1)*5, y-2-float32(j%2)*3, 4, 0xffc35c)
		}
	}
}

func (b brush) telescope(x, y float32) {
	for _, u := range []float32{-27, 0, 27} {
		b.line(x, y-39, x+u, y+12, 4, 0x74422c)
	}
	b.Save().Translate(x, y-42).Rotate(.4)
	b.box(-42, -3, 84, 7, 1, 0x333241)
	b.fade(-33, -8, 59, 16, 3, 0xffca65, 0xa35429)
	b.box(-39, -11, 8, 22, 3, 0x364044)
	b.box(-34, -10, 4, 20, 1, 0xffdb86)
	b.box(15, -9, 6, 18, 1, 0x374348)
	b.dot(0, 3, 6, 0x41352b)
	b.dot(0, 3, 3, 0xf2a14d)
	b.Restore()
}

func (b brush) bulletin(x, y, w float32) {
	for _, u := range []float32{x - w*.39, x + w*.39} {
		b.box(u-4, y-28, 8, 82, 3, 0x693b2d)
	}
	b.box(x-w/2-2, y-58, w+4, 66, 5, 0x79412c)
	b.box(x-w/2, y-57, w, 61, 4, 0xf6b75e)
	b.box(x-w/2+4, y-53, w-8, 53, 2, 0xba7241)
	for j := range 4 {
		b.Save().Translate(x+w*(float32(j)*.213-.32), y-32+float32(j%2)*7).Rotate(float32(j%2)*.24 - .12)
		u := w * .09
		b.box(-u, -16, 2*u, 34, 1, at([]uint32{0xffdda1, 0xfff5d1, 0x99d6be, 0xffbaa2}, j))
		for k := range 4 {
			v := float32(k)*5 - 6
			b.line(-u*.68, v, u*.65, v, 1.6, 0xa07053)
		}
		b.dot(0, -14, 2.8, 0xc94a36)
		b.Restore()
	}
}
func (b brush) folding() {
	b.shadow(0, 19, 21, 7)
	for _, u := range []float32{-14, 14} {
		b.line(-u, 0, u, 18, 3, 0x693928)
		b.line(u, -23, u, 1, 3, 0x713627)
	}
	b.wood(-18, -23, 36, 11)
	b.wood(-19, -3, 38, 9)
}

func (b brush) beanbag(i int) {
	c := at([]uint32{0xf4aa46, 0x5aa79b, 0xf7cb66, 0xd26750, 0x67a7b7}, i)
	b.shadow(0, 8, 32, 10)
	b.oval(0, -1, 25, 16, 0x8a4637)
	b.oval(-1, -4, 25, 16, c)
	b.oval(-4, -7, 17, 9, 0xffd78c)
	b.oval(-4, -6, 16, 8, c)
}
func (b brush) cat(x, y float32) {
	b.shadow(x, y+5, 48, 10)
	b.oval(x, y+2, 33, 8, 0x337164)
	b.oval(x, y, 33, 7, 0x6eb099)
	b.oval(x, y-7, 24, 12, 0xe08039)
	for _, u := range []float32{-22, -7} {
		b.SetFillColor(core.RGB(0xcc6633)).BeginPath().MoveTo(x+u-5, y-14).LineTo(x+u, y-25).LineTo(x+u+5, y-14).ClosePath().Fill()
	}
	for i := range 3 {
		u := x + float32(i*5)
		b.line(u, y-17, u+2, y-13, 2.1, 0xb9612d)
	}
	b.oval(x-14, y-10, 13, 10, 0xffbf63)
	b.line(x-21, y-10, x-18, y-9, 1.6, 0x673326)
	b.line(x-11, y-9, x-8, y-10, 1.6, 0x673326)
	b.oval(x-14, y-6, 5, 3, 0xffedca)
	b.dot(x-14, y-7, 1.6, 0x683526)
	b.SetLineWidth(6).SetStrokeColor(core.RGB(0xffbc5e)).BeginPath().MoveTo(x+20, y-8).QuadTo(x+22, y+2, x-3, y).Stroke()
}

// A lantern and a few small objects give the front of the room its own light.
func (b brush) lantern(x, y float32) {
	b.shadow(x, y, 29, 8)
	b.line(x, y, x, y-60, 4, 0x684431)
	b.oval(x, y, 15, 4, 0x77472c)
	b.oval(x, y-2, 12, 3, 0xb5713d)
	b.pool(x, y-51, 85, 91, 0xffb842, .65)
	b.pool(x, y-51, 42, 45, 0xffe892, .82)
	b.box(x-6, y-74, 12, 37, 3, 0x86472c)
	b.oval(x, y-56, 17, 17, 0xe99743)
	b.oval(x, y-56, 15, 16, 0xffcf69)
	b.pool(x, y-56, 13, 18, 0xfffee5, 1)
	for j := range 4 {
		v := y - 65 + float32(j)*6
		b.line(x-14, v, x+14, v, 1, 0xf8b951)
	}
}

func (b brush) paper(x, y float32) {
	b.shadow(x, y, 27, 6)
	b.Save().Translate(x, y-8).Rotate(.12)
	b.box(-17, -6, 34, 16, 2, 0xb8845a)
	b.box(-17, -8, 34, 16, 2, 0xffefc9)
	b.box(-14, -5, 9, 9, 1, 0x518071)
	for i := range 3 {
		v := float32(i*4 - 5)
		b.line(-1, v, 13, v, 1.5, 0xae7455)
	}
	b.Restore()
}

func (b brush) yarn(x, y float32) {
	b.shadow(x, y+6, 19, 6)
	b.SetLineWidth(2).SetStrokeColor(core.RGB(0xa74b3e)).BeginPath().MoveTo(x, y).CubicTo(x+12, y+22, x+23, y-8, x+29, y+6).Stroke()
	b.dot(x, y-3, 10, 0xb84c36)
	b.dot(x-1, y-4, 8, 0xe78058)
	for i := range 3 {
		u := x + float32(i*3)
		b.line(u-7, y-8, u-3, y, 1.6, 0xffb474)
	}
}
