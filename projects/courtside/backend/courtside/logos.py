"""Capture-time logo sanitization; public exports never fetch images."""
import base64
import binascii
import io
import struct
import urllib.parse
import warnings


MAX_LOGO_BYTES = 24*1024


def https_host(value):
    if not isinstance(value, str) or any(c.isspace() for c in value):
        return None
    try:
        url = urllib.parse.urlsplit(value)
        if (url.scheme == 'https' and url.hostname and url.username is None
                and url.password is None and url.port in (None, 443) and not url.fragment):
            return url.hostname
    except ValueError:
        pass
    return None


def public_logo(value):
    """Only CDN URLs or bounded, resized PNG data can leave saved private state."""
    if https_host(value) == 'g.espncdn.com':
        return value
    prefix = 'data:image/png;base64,'
    if not isinstance(value, str) or not value.startswith(prefix) or len(value) > MAX_LOGO_BYTES:
        return None
    try:
        raw = base64.b64decode(value[len(prefix):], validate=True)
        if raw[:16] != b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR':
            return None
        width, height = struct.unpack('>II', raw[16:24])
        return value if 0 < width <= 96 and 0 < height <= 96 else None
    except (ValueError, binascii.Error, struct.error):
        return None


def capture_logo(store, client, source, now):
    host = https_host(source)
    if host == 'g.espncdn.com':
        return source
    if not host:
        return None
    key = f'team_logo:{source}'
    cached = store.get_preference(key, {})
    if cached.get('date') == now.date().isoformat():
        return public_logo(cached.get('logo'))
    logo = None
    try:
        from PIL import Image
    except ImportError:
        store.set_preference(key, {'date': now.date().isoformat(), 'logo': None})
        return None
    try:
        raw = client.get_image(source)
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                source_image = image.convert('RGBA')
            # Shrink, then reduce colours, until the embedded PNG fits the public size cap.
            for size, colours in ((96, None), (96, 128), (72, 128), (64, 64)):
                image = source_image.copy()
                image.thumbnail((size, size))
                # A fresh image drops source metadata, including embedded URLs/comments.
                clean = Image.new('RGBA', image.size)
                clean.paste(image)
                if colours:
                    clean = clean.quantize(colors=colours)
                output = io.BytesIO()
                clean.save(output, format='PNG', optimize=True)
                logo = public_logo('data:image/png;base64,' + base64.b64encode(output.getvalue()).decode('ascii'))
                if logo:
                    break
    except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        pass
    store.set_preference(key, {'date': now.date().isoformat(), 'logo': logo})
    return logo
