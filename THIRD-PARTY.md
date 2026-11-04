# Third-party components

## tmux (bundled binaries `daemon/tmux-linux-x86_64`, `daemon/tmux-linux-aarch64`)

Superlite bundles a statically linked tmux binary as its terminal server
(ticket term-list-reconnect). The x86_64 binary is the unmodified release
artifact `tmux.linux-amd64.gz` from https://github.com/mjakob-gh/build-static-tmux
(build script: MIT). The aarch64 binary is the unmodified `tmux` from the release
artifact `tmux-3.7b-linux-arm64.tar.gz` of https://github.com/tmux/tmux-builds.
Both link the following components statically:

- tmux — ISC License. Copyright (c) 2007 Nicholas Marriott and contributors.
  https://github.com/tmux/tmux/blob/master/COPYING
- libevent — BSD 3-Clause License. Copyright (c) 2000-2007 Niels Provos,
  2007-2012 Niels Provos and Nick Mathewson. https://libevent.org/LICENSE.txt
- ncurses — MIT-style license (X11). Copyright (c) 1998-2024 Free Software
  Foundation, Inc. https://invisible-island.net/ncurses/ncurses-license.html
- musl libc — MIT License. Copyright (c) 2005-2020 Rich Felker et al.
  https://git.musl-libc.org/cgit/musl/tree/COPYRIGHT

The permission notices above apply to the bundled binaries. Superlite itself
does not modify tmux; user configuration is layered through a separate
tmux.conf.

## VS Code terminal link parsing (`front/src/ui/editor/terminalLinkParsing.ts`)

The terminal path link regexes (line/column suffixes and unix/Windows path
clauses) are ported from
`src/vs/workbench/contrib/terminalContrib/links/browser/terminalLinkParsing.ts`
of https://github.com/microsoft/vscode.

- Copyright (c) Microsoft Corporation. All rights reserved. Licensed under the
  MIT License. https://github.com/microsoft/vscode/blob/main/LICENSE.txt

## markdown-it (npm, bundled into the front build)

The markdown preview (`front/src/ui/editor/markdownRender.ts`) renders with
markdown-it 15 and its runtime dependencies, which are bundled into the front
build.

- markdown-it — MIT License. Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin.
  https://github.com/markdown-it/markdown-it/blob/master/LICENSE
- linkify-it — MIT License. Copyright (c) 2015 Vitaly Puzrin.
  https://github.com/markdown-it/linkify-it/blob/master/LICENSE
- mdurl — MIT License. Copyright (c) 2015 Vitaly Puzrin, Alex Kocharin;
  `.parse()` is based on Joyent's node.js `url` code, Copyright Joyent, Inc.
  and other Node contributors. https://github.com/markdown-it/mdurl/blob/master/LICENSE
- uc.micro, punycode.js — MIT License. Copyright Mathias Bynens.
  https://github.com/markdown-it/uc.micro/blob/master/LICENSE.txt
- entities — BSD 2-Clause License. Copyright (c) Felix Böhm.
  https://github.com/fb55/entities/blob/main/LICENSE

## PDF.js (npm `pdfjs-dist`, bundled into the front build)

The PDF viewer (`front/src/ui/editor/PdfJsView.vue`) renders with pdfjs-dist 6
(the library, its worker and the `web/pdf_viewer` components and stylesheet),
which are bundled into the front build as a separate chunk.

- PDF.js — Apache License 2.0. Copyright Mozilla Foundation.
  https://github.com/mozilla/pdf.js/blob/master/LICENSE

The viewer also bundles these pdfjs-dist resources, fetched only when a document
needs them (license texts ship in the pdfjs-dist package next to each file):

- Adobe CMaps (`cmaps/*.bcmap`, for fonts not embedded in the PDF) — BSD
  3-Clause License. Copyright 1990-2009 Adobe Systems Incorporated.
- OpenJPEG (`wasm/openjpeg*`, JPEG 2000 images) — BSD 2-Clause License.
  Copyright (c) 2002-2014 Universite catholique de Louvain (UCL), Belgium and
  other contributors; pdf.js glue Copyright (c) 2024 Mozilla Foundation.
- PDFium JBIG2 decoder (`wasm/jbig2*`, JBIG2 images) — BSD 3-Clause License.
  Copyright 2014 The PDFium Authors; pdf.js glue Apache License 2.0.
- qcms (`wasm/qcms_bg.wasm`, ICC color profiles) — MIT License. Copyright (C)
  2009-2024 Mozilla Corporation, Copyright (C) 1998-2007 Marti Maria.
