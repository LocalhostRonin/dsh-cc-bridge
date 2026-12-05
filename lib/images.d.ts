import type { ContentBlock, ImageBlock, LlmImageRequestPricing, RequestMessage } from '@deepseek-ai/dsh-llm';
import type { McpContentItem } from './tools.ts';
export declare const REQUEST_IMAGE_BYTES = 3932160;
export declare const MAX_REQUEST_IMAGES = 100;
export declare const MAX_REQUEST_IMAGE_BASE64_BYTES: number;
type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export interface ImageRef {
    readonly attachmentId: string;
    readonly mediaType: ImageMediaType;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly name?: string;
}
export interface ImageTarget {
    readonly width: number;
    readonly height: number;
    readonly maxBytes: number;
}
export interface RequestImage {
    readonly data: Uint8Array;
    readonly mediaType: ImageMediaType;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
}
export interface ImageAttachments {
    readImageRequest(ref: ImageRef, target: ImageTarget, signal?: AbortSignal): Promise<RequestImage>;
}
export interface PromptImage {
    readonly mediaType: ImageMediaType;
    readonly data: string;
    readonly digest: string;
}
export type Part = string | PromptImage;
export interface RenderedImage {
    readonly text: string;
    readonly image?: PromptImage;
}
export type RenderedImages = ReadonlyMap<ContentBlock, RenderedImage>;
export declare const NO_IMAGES: RenderedImages;
export declare const requestTargetFor: (model: string, ref: ImageRef) => ImageTarget;
export declare const imagePricing: (model: string) => LlmImageRequestPricing;
export declare const imageBlocksOf: (messages: readonly RequestMessage[]) => ImageBlock[];
export declare const renderImages: (blocks: readonly ImageBlock[], model: string, attachments: ImageAttachments | undefined, signal: AbortSignal | undefined) => Promise<RenderedImages>;
export declare const joinParts: (groups: readonly (readonly Part[])[], glue: string) => Part[];
export declare const joinLines: (lines: readonly Part[]) => Part[];
export declare const mcpContentOf: (parts: readonly Part[]) => McpContentItem[];
export {};
//# sourceMappingURL=images.d.ts.map