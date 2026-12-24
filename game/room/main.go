// Command room is the 2.5 频道 tea room, the scene of the forum's /room page, drawn by NSGo as WebAssembly in the page. src/scene.ts builds the snapshot it shows and src/assets.ts's ROOM_JS mounts it.
package main

import "github.com/nsgo-dev/nsgo"

func main() { nsgo.Run(Root) }
