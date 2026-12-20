import type { ManifestFile, PhotoManifestItem } from "./types";

/**
 * Built-in fallback used when /scenes/manifest.json is unavailable.
 * The app is currently locked to the Red_car photo (see SCENE_ID in main.ts).
 */
export const FALLBACK_PHOTOS: PhotoManifestItem[] = [
  {
    id: "Red_car",
    title: "Red Car",
    subtitle: "红色敞篷车 · 草地与蓝天",
    imageUrl: "/pictures/Red_car.jpg",
    lightSpzUrl: "/scenes/light/Red_car.spz",
    lightJsonUrl: "/scenes/light/Red_car.json",
    highSpzUrl: "/scenes/high/Red_car.spz",
    highJsonUrl: "/scenes/high/Red_car.json"
  }
];

export async function loadPhotoManifest(): Promise<PhotoManifestItem[]> {
  try {
    const res = await fetch("/scenes/manifest.json", { cache: "no-store" });
    if (!res.ok) return FALLBACK_PHOTOS;
    const data = (await res.json()) as ManifestFile;
    if (Array.isArray(data.photos) && data.photos.length > 0) {
      return data.photos;
    }
  } catch {
    // Fall back to the built-in manifest when running before full generation.
  }
  return FALLBACK_PHOTOS;
}