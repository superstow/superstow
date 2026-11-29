# 0005. Import keeps the picked folder

- Status: accepted
- Date: 2026-11-24

## Context

Import used to drop the first folder of every path. Picking a folder called
`trading` put its subfolders at the root of the notes, with no `trading` folder,
and a zip whose entries all sat in one folder lost that folder the same way.

The drop existed so that re-importing an export would line up with the export's
manifest, which records each note's path. But the export does not wrap anything
in a folder: its notes and `manifest.json` sit at the root of the zip. So the
drop never helped the export, and it broke it in one case: when every note in
an account sat in one folder, that folder was dropped too, the paths stopped
matching the manifest, and the re-import created every note a second time.

## Decision

Import keeps paths as they are on disk or in the zip.

- **Picked folder:** the folder becomes a real folder, with its subfolders
  inside it.
- **Zip:** entries keep their paths, including a single top folder.
- **The one exception:** a superstow export that someone unzipped and zipped
  again inside a folder. When every note shares one top folder and a valid
  superstow manifest (`version: 1` with a `notes` list) sits directly in that
  folder, the folder is dropped, so the paths match the manifest again. A
  `manifest.json` from any other tool does not count.

A picked folder whose own name starts with a dot is still imported, because the
user chose it by name, and so is a zip whose notes all sit in one such folder.
Hidden folders inside it are skipped as before.

## Consequences

**Re-importing an export is idempotent again in every case.** An export zip,
and an export zip re-zipped inside a folder, both report every note as already
present and add nothing, including when every note sits in one folder.

**Importing a whole vault now files it under the vault's name.** Picking a
folder called `vault` gives `vault/notes/plan`, not `notes/plan`. That matches
what is on disk, and links still resolve because they match by note name, not
by path. Someone who wants the contents at the root can zip the folder's
contents rather than the folder.

**An unzipped export picked as a folder is still not recognised.** The folder
picker only reads markdown files, so it never sees the manifest, and those notes
are added again (now under the folder's name). This was already the case before
this change.
