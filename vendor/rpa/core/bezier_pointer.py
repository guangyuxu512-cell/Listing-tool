"""Element-targeted Bezier movement using the browser's virtual mouse."""

import math
import random
from rpa.core.errors import ActionOutcomeUnknown, Stopped


def cubic_bezier(start, control1, control2, end, steps):
    if not isinstance(steps, int) or steps < 1:
        raise ValueError('invalid curve steps')
    points = []
    for index in range(steps + 1):
        t = index / steps
        one = 1 - t
        points.append(tuple(
            one ** 3 * start[axis] + 3 * one ** 2 * t * control1[axis] +
            3 * one * t ** 2 * control2[axis] + t ** 3 * end[axis]
            for axis in (0, 1)
        ))
    return points


class BezierPointer:
    """Use the page's virtual mouse; never control the desktop mouse."""

    def __init__(self, page, guard, rng=None, step_delay_ms=12, motion_guard=None):
        self.page = page
        self.guard = guard
        self.motion_guard = motion_guard or guard
        self.rng = rng or random.SystemRandom()
        self.step_delay_ms = step_delay_ms
        self.position = None

    def click(self, locator):
        self.guard()
        if locator.count() != 1 or not locator.is_visible() or not locator.is_enabled():
            return False
        locator.scroll_into_view_if_needed(timeout=2500)
        box = locator.bounding_box(timeout=2500)
        viewport = self.page.evaluate('() => ({width: innerWidth, height: innerHeight})')
        if not box or box['width'] <= 0 or box['height'] <= 0 or not viewport or viewport['width'] <= 0 or viewport['height'] <= 0:
            return False
        left, top = max(0, box['x']), max(0, box['y'])
        right = min(viewport['width'], box['x'] + box['width'])
        bottom = min(viewport['height'], box['y'] + box['height'])
        if right - left < 2 or bottom - top < 2:
            return False
        # Stay in the central part of the element while tolerating small dimensions.
        x = self.rng.uniform(left + (right - left) * .35, left + (right - left) * .65)
        y = self.rng.uniform(top + (bottom - top) * .35, top + (bottom - top) * .65)
        start = self.position or getattr(self.page.mouse, 'position', None) or (viewport['width'] / 2, viewport['height'] / 2)
        dx, dy = x - start[0], y - start[1]
        length = max(math.hypot(dx, dy), 1)
        side_x, side_y = -dy / length, dx / length
        offset1 = self.rng.uniform(-0.15, 0.15) * length
        offset2 = self.rng.uniform(-0.15, 0.15) * length
        control1 = (start[0] + dx / 3 + side_x * offset1, start[1] + dy / 3 + side_y * offset1)
        control2 = (start[0] + dx * 2 / 3 + side_x * offset2, start[1] + dy * 2 / 3 + side_y * offset2)
        steps = max(8, min(24, int(length / 35) + 8))
        for px, py in cubic_bezier(start, control1, control2, (x, y), steps)[1:]:
            self.motion_guard()
            px = min(max(px, 0), viewport['width'] - 1)
            py = min(max(py, 0), viewport['height'] - 1)
            self.page.mouse.move(px, py)
            if self.step_delay_ms:
                self.page.wait_for_timeout(self.rng.randint(max(1, self.step_delay_ms // 2),
                                                           self.step_delay_ms * 3 // 2))
        self.position = (x, y)
        self.guard()
        # Never click if the target moved or another element intercepts the point.
        hit = locator.evaluate('''(element, point) => {
          const target = element.ownerDocument.elementFromPoint(point.x, point.y);
          return !!target && (target === element || element.contains(target));
        }''', {'x': x, 'y': y})
        if not hit:
            return False
        try:
            self.page.mouse.click(x, y)
        except Stopped:
            raise
        except Exception as error:
            # A press or release might already have reached the browser.
            raise ActionOutcomeUnknown('点击结果无法确认') from error
        return True
