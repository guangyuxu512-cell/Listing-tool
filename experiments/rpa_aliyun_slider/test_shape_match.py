import io
import unittest

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from rpa_aliyun_slider.shape_match import estimate_aliyun_drag


def encoded(array):
    stream=io.BytesIO()
    Image.fromarray(array).save(stream,format='PNG')
    return stream.getvalue()


class ShapeMatchTests(unittest.TestCase):
    def setUp(self):
        rng=np.random.default_rng(9)
        raw=rng.integers(0,180,(200,296),dtype=np.uint8)
        self.background=np.asarray(Image.fromarray(raw).filter(ImageFilter.GaussianBlur(3)),dtype=np.uint8).copy()
        image=Image.new('L',(49,50))
        draw=ImageDraw.Draw(image)
        draw.rectangle((5,4,43,45),fill=255)
        draw.ellipse((17,0,31,14),fill=255)
        self.mask=np.asarray(image)>0
        self.geometry={'bgWidth':300,'bgHeight':200,'pieceWidth':49,'pieceHeight':50,
            'pieceTopWithinBg':57,'pieceLeftWithinBg':2}

    def test_finds_distinct_bright_and_dark_cutouts(self):
        for x in (65,173):
            for value in (0,255):
                with self.subTest(x=x,value=value):
                    patch=self.background[57:107,x:x+49]
                    piece=np.zeros((50,49,4),dtype=np.uint8)
                    piece[:,:,:3]=patch[:,:,None]
                    piece[:,:,3]=np.where(self.mask,255,0)
                    background=self.background.copy()
                    background[57:107,x:x+49][self.mask]=value
                    distance=estimate_aliyun_drag(encoded(background),encoded(piece),self.geometry)
                    self.assertAlmostEqual(distance,x/(296/300)-2,delta=3)

    def test_rejects_image_without_a_distinct_cutout(self):
        piece=np.zeros((50,49,4),dtype=np.uint8)
        piece[:,:,:3]=self.background[57:107,173:222,None]
        piece[:,:,3]=np.where(self.mask,255,0)
        with self.assertRaises(ValueError):
            estimate_aliyun_drag(encoded(self.background),encoded(piece),self.geometry)


if __name__=='__main__':unittest.main()
