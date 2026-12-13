"""Prepare the active Blender scene for the website. Keep the film project intact."""

from math import radians

import bpy

scene = bpy.context.scene
scene.render.resolution_x = 3840
scene.render.resolution_y = 2160
scene.render.filepath = f"//frames/banner-{scene.name}/"

# Leave room above the main action for the transparent navigation.
scene.camera.data.lens = 43
scene.camera.data.shift_y = 0.032

# Frame one doubles as the landing page when playback finishes.
scene.frame_set(1)
calendar = next(obj for obj in scene.objects if obj.name.startswith("September • Binding"))
calendar.location = (3.87, -0.15, 1.25)
calendar.rotation_euler = tuple(map(radians, (11, -22, -11)))
calendar.scale = (0.98,) * 3
for prop in ("location", "rotation_euler", "scale"):
    calendar.keyframe_insert(data_path=prop, frame=1)

# Sample UI labels at delivery resolution with a narrow antialiasing filter.
scene.render.filter_size = 0.75
scene.eevee.taa_render_samples = 4
scene.render.dither_intensity = 0.35
scene.render.image_settings.file_format = "BMP"
