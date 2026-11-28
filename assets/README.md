# dumpbox artwork

All artwork here is original, created for dumpbox, and maintained as editable
SVG source files. The PNG files are generated from the SVGs with
`python3` + `Rsvg`/`cairo` (no rights or attribution obligations beyond the
project's own MIT licence).

| File | Purpose | Source |
| --- | --- | --- |
| `dumpbox-wordmark.svg` / `.png` | Lowercase wordmark | SVG |
| `dumpbox-icon.svg` / `.png` | Application icon | SVG |
| `favicon.svg` / `.png` | Web favicon | SVG |
| `architecture-diagram.svg` / `.png` | Server/client architecture diagram | SVG |
| `server-product.svg` / `.png` | Server product illustration | SVG |
| `client-product.svg` / `.png` | Desktop client illustration | SVG |
| `social-preview.svg` / `.png` | GitHub social preview (1280×640) | SVG |

To regenerate a PNG:

```sh
python3 - <<'PY'
import gi
gi.require_version('Rsvg','2.0')
from gi.repository import Rsvg
import cairo
def render(src, dst, w, h):
    svg = Rsvg.Handle.new_from_file(src)
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, w, h)
    ctx = cairo.Context(surf)
    ctx.scale(w/svg.props.width, h/svg.props.height)
    svg.render_cairo(ctx)
    surf.write_to_png(dst)
PY
```

Visual identity uses black (`#000000`) backgrounds with a pure white
(`#ffffff`) cube symbol. To regenerate a PNG from its SVG, use the command
above. The icon is the same simple "box/cube" mark used in
`frontend/public/dumpbox-icon.svg`, redrawn as vector artwork; geometry is
unchanged — only colours differ.

**These illustrations are concept artwork, not screenshots.** Never label
concept artwork as a real product screenshot.
