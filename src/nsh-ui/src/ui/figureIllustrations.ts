// The illustrated guide's vector artwork uses a 146 × 95 view box.
export type ArtworkTone = "face" | "side" | "inset" | "accent" | "solid";
export type ArtworkPath = { d: string; tone: ArtworkTone };
export type ArtworkGroup = { matrix?: [number, number, number, number, number, number]; paths: readonly ArtworkPath[] };

export const figureArtwork = {
  desktop: [
    { matrix: [1, 0.21, -0.44, 0.72, 38, 6], paths: [
      { tone: "side", d: "M9 65h96l7 5H16Z M105 0l7 5v65l-7-5Z" },
      { tone: "face", d: "M9 0h96v65H9Z" },
      { tone: "side", d: "M16 8h82v10H16Z" },
      { tone: "inset", d: "M16 18h82v39H16Z M38 18v39 M21 25h11m-11 7h8m-8 7h11 M45 28h35m-35 7h22m-22 7h36" },
      { tone: "accent", d: "M45 48h18v4H45Z" },
    ] },
    { matrix: [1, 0.21, -0.44, 0.72, 57, 66], paths: [
      { tone: "side", d: "M0 0h70v9H0Z" },
      { tone: "inset", d: "M9 4h51" },
    ] },
  ],
  runtime: [
    { matrix: [1, 0.21, -0.44, 0.72, 36, 31], paths: [
      { tone: "side", d: "M0 0h96v55H0Z" },
      { tone: "face", d: "M0 0h96v50H0Z" },
    ] },
    { matrix: [1, 0.21, -0.44, 0.72, 36, 20], paths: [
      { tone: "side", d: "M0 0h96v55H0Z" },
      { tone: "face", d: "M0 0h96v50H0Z" },
    ] },
    { matrix: [1, 0.21, -0.44, 0.72, 36, 9], paths: [
      { tone: "side", d: "M0 0h96v55H0Z" },
      { tone: "face", d: "M0 0h96v50H0Z" },
      { tone: "inset", d: "M15 16h24m18 0h23M15 33h24m18 0h23M26 16v17m42-17v17" },
      { tone: "accent", d: "M38 12h20v26H38Z" },
      { tone: "accent", d: "M11 13h7v7h-7z M11 30h7v7h-7z M79 13h7v7h-7z M79 30h7v7h-7z" },
    ] },
  ],
  artifacts: [
    { matrix: [1, 0.21, -0.44, 0.72, 32, 4], paths: [
      { tone: "side", d: "M12 69h95l5 4H17Z M107 0l5 4v69l-5-4Z" },
      { tone: "face", d: "M12 0h95v69H12Z" },
      { tone: "inset", d: "M21 11h78M21 21h31v27H21Z M57 22h42m-42 8h29m-29 8h35m-35 8h22" },
      { tone: "accent", d: "M25 31h23v13H25Z" },
    ] },
    { matrix: [1, 0.21, -0.44, 0.72, 85, 39], paths: [
      { tone: "side", d: "M0 46h58l4 4H4Z M58 0l4 4v46l-4-4Z" },
      { tone: "face", d: "M0 0h58v46H0Z" },
      { tone: "inset", d: "M0 10h58M10 19l5 4-5 4m11 0h15" },
      { tone: "accent", d: "M10 34h30v4H10Z" },
    ] },
  ],
  phone: [
    { matrix: [1, 0.21, -0.44, 0.72, 68, 6], paths: [
      { tone: "side", d: "M0 0h50v96H0Z" },
      { tone: "face", d: "M0 0h46v92H0Z" },
      { tone: "inset", d: "M7 14h32v61H7Z M17 7h12M18 84h10 M12 24h21m-21 8h16m-16 18h21m-21 8h14" },
      { tone: "accent", d: "M12 63h22v6H12Z" },
    ] },
  ],
  relay: [
    { matrix: [1, 0.21, -0.44, 0.72, 40, 17], paths: [
      { tone: "side", d: "M0 0h92v63H0Z" },
      { tone: "face", d: "M0 0h92v57H0Z" },
      { tone: "inset", d: "M10 16h23l11 12h10l11-12h17M10 40h23l11-12m10 0 11 12h17" },
      { tone: "accent", d: "M39 19h20v19H39Z" },
      { tone: "accent", d: "M6 12h8v8H6Z M6 36h8v8H6Z M78 12h8v8h-8Z M78 36h8v8h-8Z" },
    ] },
  ],
  server: [
    { matrix: [1, 0.21, -0.44, 0.72, 39, 13], paths: [
      { tone: "side", d: "M0 71h98l6 4H6Z M98 0l6 4v71l-6-4Z" },
      { tone: "face", d: "M0 0h98v71H0Z" },
      { tone: "side", d: "M8 9h82v13H8Z M8 29h82v13H8Z M8 49h82v13H8Z" },
      { tone: "inset", d: "M26 15h47M26 35h47M26 55h47" },
      { tone: "solid", d: "M13.5 15 a2.5 2.5 0 1 0 5 0 a2.5 2.5 0 1 0 -5 0Z" },
      { tone: "solid", d: "M13.5 35 a2.5 2.5 0 1 0 5 0 a2.5 2.5 0 1 0 -5 0Z" },
      { tone: "solid", d: "M13.5 55 a2.5 2.5 0 1 0 5 0 a2.5 2.5 0 1 0 -5 0Z" },
    ] },
  ],
  workspace: [
    { matrix: [1, 0.21, -0.44, 0.72, 40, 9], paths: [
      { tone: "side", d: "M0 61h105l5 5H5Z M105 11l5 5v50l-5-5Z" },
      { tone: "face", d: "M0 0h38l10 11h57v50H0Z" },
      { tone: "inset", d: "M0 20h105 M14 31h28v18H14Z M50 32h39m-39 8h27m-27 8h39" },
      { tone: "accent", d: "M20 36h17v8H20Z" },
    ] },
  ],
} satisfies Record<string, readonly ArtworkGroup[]>;
