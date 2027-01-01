import type { MetadataRoute } from "next";

/** What the app is called and looks like once installed on a phone or computer. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Momentum",
    short_name: "Momentum",
    description: "Live gainers and losers in USDT perpetual futures, on ten exchanges.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#090B0E",
    theme_color: "#090B0E",
    categories: ["finance"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      // Full-bleed: Android cuts it to the phone's own icon shape.
      { src: "/icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
