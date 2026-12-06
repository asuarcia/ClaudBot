; ─────────────────────────────────────────────────────────────────────────────
; The card: frosted glass, drawn first in every skin that includes this.
;
; Rainmeter can't blur what's behind it, but these skins live on the desktop layer,
; so what's behind them is always the wallpaper. native.ps1 blurs that once into
; glass.png at screen size, and each card shows the piece it is sitting on. It
; follows the card when dragged. With no glass.png the tint alone still reads fine.
;
; Needs W and H from the skin.
; ─────────────────────────────────────────────────────────────────────────────

[GlassMask]
Meter=Shape
Shape=Rectangle 0,0,#W#,#H#,#Radius# | Fill Color 255,255,255,255 | StrokeWidth 0

[Glass]
Meter=Image
Container=GlassMask
ImageName=#DataDir#\glass.png
ImageCrop=#CURRENTCONFIGX#,#CURRENTCONFIGY#,#W#,#H#
W=#W#
H=#H#
DynamicVariables=1

[GlassTint]
Meter=Shape
Shape=Rectangle 0.5,0.5,(#W#-1),(#H#-1),#Radius# | Fill Color #Tint# | StrokeWidth 1 | Stroke Color #Edge#
