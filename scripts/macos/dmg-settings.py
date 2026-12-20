from pathlib import Path
from plistlib import loads


app = Path(defines["app"]).absolute()
notes = sorted(Path(defines["extras"]).glob("*.txt")) if defines["extras"] else []
width = int(defines["width"])
height = int(defines["height"])
icon_y = int(defines["icon_y"])

format = "ULMO"
filesystem = "HFS+"
files = [str(app), *(str(note) for note in notes)]
symlinks = {"Applications": "/Applications"}
# Keep the notes available through Finder's Show Hidden Files command.
hide = [note.name for note in notes]
plist = Path("Contents/Info.plist")
icon_name = loads((app / plist).read_bytes()).get("CFBundleIconFile")
if icon_name:
    icon_file = app / "Contents" / "Resources" / icon_name
    if not icon_file.suffix:
        icon_file = icon_file.with_suffix(".icns")
    if icon_file.is_file():
        icon = str(icon_file)

background = defines["background"]
window_rect = ((100, 110), (width, height))
icon_size = 196
text_size = 15
arrange_by = None
icon_locations = {app.name: (width // 4, icon_y), "Applications": (width * 3 // 4, icon_y)}


def create_hook(mount_point, _options):
    # dmgbuild uses ditto to preserve bundle metadata. Refuse to publish an
    # image if an input failed to copy into the volume.
    volume = Path(mount_point)
    payload = [(app / plist, volume / app.name / plist), *((note, volume / note.name) for note in notes)]
    for source, target in payload:
        if target.stat().st_size != source.stat().st_size:
            raise ValueError(f"Incomplete DMG payload: {target.name}")
