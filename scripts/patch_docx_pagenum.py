#!/usr/bin/env python3
"""Post-process: remove empty pgNumType, patch body footer PAGE field with \\* arabic."""
import sys, zipfile, shutil, re, os

path = sys.argv[1]
tmp = path + ".tmp"
shutil.copy(path, tmp)

zin = zipfile.ZipFile(tmp, "r")
names = zin.namelist()
out = zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED)

for name in names:
    data = zin.read(name)
    if name == "word/document.xml":
        xml = data.decode("utf-8")
        xml = xml.replace("<w:pgNumType/>", "")
        data = xml.encode("utf-8")
    elif re.match(r"word/footer\d+\.xml", name):
        xml = data.decode("utf-8")
        # Patch bare PAGE instrText with explicit arabic format switch (WPS compat)
        xml = re.sub(
            r"(<w:instrText[^>]*>)\s*PAGE\s*(</w:instrText>)",
            r"\1 PAGE \\* arabic \\* MERGEFORMAT \2",
            xml,
        )
        data = xml.encode("utf-8")
    out.writestr(name, data)

zin.close()
out.close()
os.remove(tmp)
print("patched:", path)
