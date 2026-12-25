"use client";

import { useEffect, useState } from "react";
import { dataUrlBytes } from "@/lib/audio";

/** Audio controls for a stored recording. Safari won't reliably play data: URLs, so it gets a blob: one. */
export function AudioPlayer({ dataUrl, name }: { dataUrl: string; name: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([dataUrlBytes(dataUrl)], { type: "audio/mpeg" }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [dataUrl]);
  return <audio controls preload="metadata" src={src} aria-label={`Play ${name}`} className="h-10 w-64 max-w-full" />;
}
