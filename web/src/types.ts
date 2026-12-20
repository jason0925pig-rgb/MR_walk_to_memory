export type QualityTier = "light" | "high";

export interface SceneWindSidecar {
  ground: number;
  up: number;
  stillBox: [number, number, number, number];
  stillDepth: number;
  waterBox?: [number, number, number, number];
}

export interface SceneSidecar {
  format?: string;
  version: number;
  cameraHeight?: number;
  imageSize?: [number, number];
  edgeFrame?: number[];
  wind?: SceneWindSidecar;
}

export interface PhotoManifestItem {
  id: string;
  title: string;
  subtitle: string;
  imageUrl: string;
  lightSpzUrl: string;
  lightJsonUrl: string;
  highSpzUrl: string;
  highJsonUrl: string;
  hasLight?: boolean;
  hasHigh?: boolean;
  defaultWaterBox?: [number, number, number, number];
}

export interface ManifestFile {
  generatedAt?: string;
  photos: PhotoManifestItem[];
}
