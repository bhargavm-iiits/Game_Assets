# Headless Blender converter used by `npm run convert`.
#   blender --background --factory-startup --python blender_convert.py -- <job.json>
# job.json: {"input": "...", "outdir": "...", "base": "Name", "targets": ["glb","obj","fbx"], "report": "..."}
# Imports the source once, writes each target with its textures, then re-imports every output into an empty
# scene and compares geometry with the source. Results (and any errors) go to the report JSON.
import bpy, json, os, sys, traceback

args = sys.argv[sys.argv.index("--") + 1:]
job = json.load(open(args[0], encoding="utf-8"))
report = {"source": None, "outputs": {}, "blender": bpy.app.version_string}


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def do_import(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    elif ext == ".stl":
        bpy.ops.wm.stl_import(filepath=path)
    else:
        raise RuntimeError("unsupported input " + ext)


def stats():
    dg = bpy.context.evaluated_depsgraph_get()
    verts = tris = meshes = 0
    for ob in bpy.context.scene.objects:
        if ob.type != "MESH":
            continue
        ev = ob.evaluated_get(dg)
        me = ev.to_mesh()
        me.calc_loop_triangles()
        verts += len(me.vertices)
        tris += len(me.loop_triangles)
        meshes += 1
        ev.to_mesh_clear()
    images = [i for i in bpy.data.images if i.users and i.type == "IMAGE" and (i.has_data or i.filepath or i.packed_file)]
    return {"meshes": meshes, "verts": verts, "tris": tris, "images": len(images)}


def materialize_images(texdir):
    """Write every image to disk as PNG/JPG so OBJ/FBX exporters can copy or embed them."""
    os.makedirs(texdir, exist_ok=True)
    used = set()
    for img in bpy.data.images:
        if img.type != "IMAGE" or not img.users:
            continue
        name = bpy.path.clean_name(os.path.splitext(img.name)[0]) or "texture"
        src_ext = os.path.splitext(img.filepath)[1].lower()
        ext = ".jpg" if src_ext in (".jpg", ".jpeg") or (img.file_format == "JPEG") else ".png"
        out = os.path.join(texdir, name + ext)
        n = 2
        while out.lower() in used:
            out = os.path.join(texdir, "%s_%d%s" % (name, n, ext))
            n += 1
        used.add(out.lower())
        try:
            img.file_format = "JPEG" if ext == ".jpg" else "PNG"
            img.save(filepath=out)
            img.filepath = out
            if img.packed_file:
                img.unpack(method="REMOVE")
        except Exception as e:  # keep going; validation reports missing maps
            report.setdefault("warnings", []).append("image %s: %s" % (img.name, e))


try:
    reset()
    do_import(job["input"])
    src = stats()
    report["source"] = src
    if src["tris"] == 0:
        raise RuntimeError("source has no mesh triangles")
    work = os.path.join(job["outdir"], "_work")
    os.makedirs(work, exist_ok=True)
    materialize_images(os.path.join(work, "textures"))
    outs = {}
    for t in job["targets"]:
        d = os.path.join(job["outdir"], t)
        os.makedirs(d, exist_ok=True)
        path = os.path.join(d, job["base"] + "." + t)
        try:
            if t == "glb":
                bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", export_image_format="AUTO", export_apply=True)
            elif t == "obj":
                bpy.ops.wm.obj_export(filepath=path, path_mode="COPY", export_materials=True, export_pbr_extensions=True, export_uv=True, export_normals=True, apply_modifiers=True)
            elif t == "fbx":
                bpy.ops.export_scene.fbx(filepath=path, path_mode="COPY", embed_textures=True, use_mesh_modifiers=True, apply_scale_options="FBX_SCALE_ALL")
            outs[t] = path
        except Exception as e:
            report["outputs"][t] = {"ok": False, "error": "export failed: %s" % e}
    # Validate by re-importing each output into an empty scene.
    for t, path in outs.items():
        try:
            reset()
            do_import(path)
            s = stats()
            tol = max(2, int(src["tris"] * 0.02))
            ok = s["tris"] > 0 and abs(s["tris"] - src["tris"]) <= tol
            err = None if ok else "geometry mismatch: %d triangles vs %d in source" % (s["tris"], src["tris"])
            if ok and src["images"] > 0 and s["images"] == 0:
                ok, err = False, "textures were lost (%d in source, 0 after export)" % src["images"]
            report["outputs"][t] = {"ok": ok, "path": path, "stats": s, "error": err}
        except Exception as e:
            report["outputs"][t] = {"ok": False, "path": path, "error": "re-import failed: %s" % e}
except Exception as e:
    report["error"] = "%s\n%s" % (e, traceback.format_exc()[-1500:])

json.dump(report, open(job["report"], "w", encoding="utf-8"), indent=2)