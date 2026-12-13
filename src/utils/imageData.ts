import { z } from 'zod';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_DATA_URL_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 40;

export interface DecodedImageData {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  buffer: Buffer;
}

export function decodeImageDataUrl(value: string): DecodedImageData | null {
  const match = /^data:(image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  const mimeType = match?.[1];
  const encoded = match?.[2];
  if (!mimeType || !encoded) return null;
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES || buffer.toString('base64') !== encoded) return null;
  const validSignature = mimeType === 'image/png'
    ? buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mimeType === 'image/jpeg'
      ? buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
      : buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  if (!validSignature) return null;
  return { mimeType: mimeType as DecodedImageData['mimeType'], buffer };
}

export const imageDataUrlSchema = z
  .string()
  .max(MAX_IMAGE_DATA_URL_LENGTH)
  .refine((value) => decodeImageDataUrl(value) !== null, 'Upload a valid PNG, JPEG or WebP image up to 2 MB');
