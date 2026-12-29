"""Images are re-encoded (drops EXIF/GPS/embedded payloads) and a thumbnail is made."""
from __future__ import annotations

import warnings

from PIL import Image, ImageOps

from .detect import JPEG, Rejected

MAX_PIXELS = 80_000_000
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


def clean_image(src: str, detected: str, out_dir: str) -> tuple[str, str]:
    """returns (clean file path, thumbnail path)"""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(src) as im:
                im.load()
                im = ImageOps.exif_transpose(im)
                if detected == JPEG:
                    clean = f"{out_dir}/clean.jpg"
                    im.convert("RGB").save(clean, "JPEG", quality=90, optimize=True)
                else:
                    clean = f"{out_dir}/clean.png"
                    im.save(clean, "PNG", optimize=True)
                thumb = f"{out_dir}/thumb.png"
                t = im.convert("RGB")
                t.thumbnail((400, 400))
                t.save(thumb, "PNG")
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as e:
        raise Rejected("unsafe_content", "image is too large (decompression bomb)") from e
    except Exception as e:
        raise Rejected("corrupt_file", f"cannot read image: {e}") from e
    return clean, thumb
