export const AVATAR_RESERVATION: 2097152;
export interface AvatarVolumeConfig { root: string; id: string; capacity: bigint }
export function readAvatarVolume(): Promise<AvatarVolumeConfig>;
