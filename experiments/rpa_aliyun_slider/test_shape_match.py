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

    def test_login_image_with_proportional_lead_is_matched(self):
        # An independently generated textured image with a weaker distractor
        # resembles the low-contrast login image seen on the affected device.
        rng=np.random.default_rng(3)
        raw=rng.integers(0,256,(200,296),dtype=np.uint8)
        background=np.asarray(Image.fromarray(raw).filter(ImageFilter.GaussianBlur(3)),dtype=np.uint8).copy()
        mask_image=Image.new('L',(49,50));draw=ImageDraw.Draw(mask_image)
        draw.rectangle((4,4,44,45),fill=255);draw.ellipse((16,0,31,14),fill=255)
        draw.ellipse((40,18,48,32),fill=255);mask=np.asarray(mask_image)>0
        piece=np.zeros((50,49,4),dtype=np.uint8);piece[:,:,:3]=100;piece[:,:,3]=np.where(mask,255,0)
        for x,lighten in ((164,44),(80,25)):
            patch=background[57:107,x:x+49]
            patch[mask]=np.clip(patch[mask].astype(int)+lighten,0,255)
        with self.assertRaises(ValueError):
            estimate_aliyun_drag(encoded(background),encoded(piece),self.geometry)
        distance=estimate_aliyun_drag(encoded(background),encoded(piece),self.geometry,login=True)
        self.assertAlmostEqual(distance,164/(296/300)-2,delta=3)

    def test_login_without_a_cutout_is_rejected(self):
        piece=np.zeros((50,49,4),dtype=np.uint8)
        piece[:,:,:3]=self.background[57:107,173:222,None]
        piece[:,:,3]=np.where(self.mask,255,0)
        with self.assertRaises(ValueError):
            estimate_aliyun_drag(encoded(self.background),encoded(piece),self.geometry,login=True)


if __name__=='__main__':unittest.main()
