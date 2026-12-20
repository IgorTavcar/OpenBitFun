import artwork from "./assets/brand-artwork.json";

export interface VectorNode {
  kind: string;
  attributes: Readonly<Partial<Record<string, string>>>;
  children: readonly VectorNode[];
}
export interface VectorArtwork {
  box: readonly number[];
  nodes: readonly VectorNode[];
}

export type CharacterId = `robot-${string}`;
export const characterIds = artwork.artworks.map(item => item.id as CharacterId);
const avatars = new Map<string, VectorArtwork>(artwork.artworks.map(item => [item.id, item]));
export const characterArtwork = (id: CharacterId) => avatars.get(id);
export const eggArtwork: VectorArtwork = artwork.egg;
export const logoArtwork: VectorArtwork = artwork.logo;
