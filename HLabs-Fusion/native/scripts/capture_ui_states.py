#!/usr/bin/env python3
"""Capture Vela's two floating surfaces transparently for UI iteration.

Uses window-ID capture (never full-screen capture), so user content is not
stored. It switches only the floating presentation with vela:// deep links;
no mouse/keyboard automation is performed.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
APP = str(ROOT / "dist/Vela.app")


def run(args: list[str]) -> None:
    subprocess.run(args, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def window_id() -> int:
    helper = Path("/tmp/vela_winid")
    if not helper.exists():
        src = Path("/tmp/vela_winid.swift")
        src.write_text(
            "import CoreGraphics\n"
            "import Foundation\n"
            "if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {\n"
            "  for w in list { let owner = w[kCGWindowOwnerName as String] as? String ?? \"\"; let layer = w[kCGWindowLayer as String] as? Int ?? 0; if owner.contains(\"Vela\") && layer == 28 { print(w[kCGWindowNumber as String] as? Int ?? 0); break } }\n"
            "}\n"
        )
        run(["/usr/bin/swiftc", "-sdk", subprocess.run(["xcrun", "--show-sdk-path"], capture_output=True, text=True).stdout.strip(), str(src), "-o", str(helper)])
    for _ in range(20):
        out = subprocess.run([str(helper)], capture_output=True, text=True).stdout.strip()
        if out.isdigit() and int(out) > 0:
            return int(out)
        time.sleep(0.25)
    raise RuntimeError("Vela floating window not found")


def capture(path: Path) -> Image.Image:
    wid = window_id()
    for _ in range(15):
        path.unlink(missing_ok=True)
        run(["screencapture", "-x", "-o", "-l", str(wid), str(path)])
        if path.exists() and path.stat().st_size > 100:
            break
        time.sleep(0.3)
    if not path.exists():
        raise RuntimeError(f"screencapture did not produce {path}")
    image = Image.open(path).convert("RGBA")
    return image


def composite(image: Image.Image, rgb: tuple[int, int, int]) -> Image.Image:
    bg = Image.new("RGBA", image.size, rgb + (255,))
    bg.alpha_composite(image)
    return bg.convert("RGB")


def reference_sheet(ours: Image.Image, reference: str | None, label: str) -> Image.Image:
    """Ours (640x448) on light neutral + optional scaled reference beside it."""
    w, h = ours.size
    panels: list[Image.Image] = [composite(ours, (246, 247, 250))]
    if reference and Path(reference).exists():
        ref = Image.open(reference).convert("RGB")
        canvas = Image.new("RGB", (w, h), (246, 247, 250))
        aspect = ref.width / ref.height
        if aspect > 2.5:
            # Wide bar reference: scale to the same width and align the capsule
            # top with ours (~9 px in window capture coordinates).
            new_w = w
            new_h = round(ref.height * new_w / ref.width)
            ref_resized = ref.resize((new_w, new_h), Image.LANCZOS)
            canvas.paste(ref_resized, (0, 9))
        else:
            new_h = h
            new_w = round(ref.width * new_h / ref.height)
            ref_resized = ref.resize((new_w, new_h), Image.LANCZOS)
            canvas.paste(ref_resized, ((w - new_w) // 2, 0))
        panels.insert(0, canvas)
    sheet = Image.new("RGB", (sum(p.width for p in panels), h), (246, 247, 250))
    x = 0
    for panel in panels:
        sheet.paste(panel, (x, 0))
        x += panel.width
    return sheet


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--round", required=True, help="e.g. 01 or 00")
    parser.add_argument("--out", default=str(ROOT / "Performance" / "ui_rounds"))
    args = parser.parse_args()
    out = Path(args.out) / f"round{args.round}"
    out.mkdir(parents=True, exist_ok=True)

    # Focused Talk or type state (blue outline + caret in the reference).
    run(["open", "-a", APP, "vela://type"])
    time.sleep(1.3)
    idle = capture(out / "idle_focus_rgba.png")

    # Listening state.
    run(["open", "-a", APP, "vela://listen"])
    time.sleep(1.8)
    listen = capture(out / "listening_rgba.png")
    run(["open", "-a", APP, "vela://stop"])
    time.sleep(0.8)

    # Neutral composites and comparison sheets against the two user images.
    composite(idle, (246, 247, 250)).save(out / "idle_focus_onlight.png")
    composite(listen, (246, 247, 250)).save(out / "listening_onlight.png")
    reference_sheet(idle, str(ROOT / "Design" / "reference_input.webp"), "input").save(out / "compare_input.png")
    reference_sheet(listen, str(ROOT / "Design" / "reference.webp"), "listening").save(out / "compare_listening.png")
    # Also keep raw whole-window RGBA on a second, slightly blue-tinted light
    # background to catch contamination/dark fringes outside the capsule.
    composite(idle, (222, 235, 248)).save(out / "idle_onblue.png")
    composite(listen, (222, 235, 248)).save(out / "listening_onblue.png")

    # Assert transparent corners/edges: no black rectangle around the UI.
    for name, img in [("idle", idle), ("listening", listen)]:
        alpha = img.getchannel("A")
        corners = [alpha.getpixel(p) for p in [(0, 0), (img.width - 1, 0), (0, img.height - 1), (img.width - 1, img.height - 1)]]
        edge_max = max(max(alpha.crop((0, 0, img.width, 6)).getdata()), max(alpha.crop((0, img.height - 6, img.width, img.height)).getdata()))
        print(f"{name}: size={img.size} corner_alpha={corners} top_bottom_alpha_max={edge_max}")
    print(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
