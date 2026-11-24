"""Normalize source image URLs without accessing or modifying the source."""
import re


def norm_img(url, square=False):
    if not url:
        return url
    if 'ecombdimg.com' not in url and '~tplv-' not in url:
        return url
    suffix = ('~tplv-5mmsx3fupr-resize:1200:1200:q100.jpeg' if square
              else '~tplv-5mmsx3fupr-image.jpeg')
    if '~tplv-' in url:
        return re.sub(r'~tplv-.*$', suffix, url)
    return url + suffix
