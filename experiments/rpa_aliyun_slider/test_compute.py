import base64
import io
import unittest

import numpy as np
from PIL import Image

from rpa_aliyun_slider.compute import compute


def encoded(array):
    stream=io.BytesIO()
    Image.fromarray(array).save(stream,format='PNG')
    return base64.b64encode(stream.getvalue()).decode('ascii')


class SliderComputeTests(unittest.TestCase):
    def test_rpa_matcher_and_trajectory_produce_consistent_distance(self):
        rng=np.random.default_rng(308)
        bg=rng.integers(0,256,size=(180,500),dtype=np.uint8)
        piece=np.empty((40,50,4),dtype=np.uint8)
        piece[:,:,:3]=bg[60:100,270:320,None]
        piece[:,:,3]=255
        result=compute({'background':encoded(bg),'piece':encoded(piece),'dpr':1,
            'geometry':{'bgWidth':250,'bgHeight':90,'pieceWidth':25,'pieceHeight':20,
                        'pieceTopWithinBg':30,'pieceLeftWithinBg':10}})
        self.assertAlmostEqual(result['distance'],125)
        self.assertAlmostEqual(result['points'][-1][0],125)

    def test_invalid_image_is_rejected(self):
        with self.assertRaises(ValueError):
            compute({'background':'not-base64','piece':'bad','dpr':1,'geometry':{}})

    def test_full_height_transparent_canvas_is_cropped_without_losing_position(self):
        rng=np.random.default_rng(309)
        bg=rng.integers(0,256,size=(180,500),dtype=np.uint8)
        piece=np.zeros((180,50,4),dtype=np.uint8)
        piece[60:100,:,:3]=bg[60:100,270:320,None]
        piece[60:100,:,3]=255
        result=compute({'background':encoded(bg),'piece':encoded(piece),'dpr':1,
            'geometry':{'bgWidth':250,'bgHeight':90,'pieceWidth':25,'pieceHeight':90,
                        'pieceTopWithinBg':0,'pieceLeftWithinBg':10}})
        self.assertAlmostEqual(result['distance'],125)


if __name__ == '__main__':
    unittest.main()
