import type { ApiError, ReviewsApi } from "./api.ts";
import { isRec, list, parseCustomQuestion, str } from "./api-values.ts";

export type FormActions = Pick<
  ReviewsApi,
  "askQuestion" | "submitReview" | "customQuestions" | "uploadReviewMedia"
>;

export interface FormTransport {
  product(id: string): string;
  pk: string;
  request(path: string, payload?: object, signal?: AbortSignal): Promise<unknown>;
  optional<T>(path: string, parse: (value: unknown) => T, empty: T): Promise<T>;
  origin: string;
  doFetch: typeof fetch;
  ApiError: typeof ApiError;
}

// Share the original request implementation, upload policy and error type with the loader.
export function formActions({
  product,
  pk,
  request,
  optional,
  origin,
  doFetch,
  ApiError,
}: FormTransport): FormActions {
  return {
    customQuestions: (productId) =>
      optional(
        `${product(productId)}/custom-questions`,
        (v) => list(isRec(v) ? v.questions : v, parseCustomQuestion),
        [],
      ),
    async submitReview({ customAnswers, ...input }) {
      const body = await request(
        `/v1/${pk}/reviews`,
        Object.keys(customAnswers).length ? { ...input, customAnswers } : input,
      );
      const rec = isRec(body) ? body : {};
      return {
        state: rec.state === "published" ? "published" : "pending",
        reviewId: str(rec.reviewId),
        uploadToken: str(rec.uploadToken),
      };
    },
    async askQuestion(productId, { body, authorDisplayName, email, website, submissionId }) {
      const result = await request(
        `${product(productId)}/questions`,
        // JSON omits absent keys and blank optional fields.
        {
          body,
          submissionId,
          authorDisplayName: authorDisplayName || undefined,
          email: email || undefined,
          website,
        },
        // Retrying a timed-out post reuses the same receipt.
        globalThis.AbortSignal?.timeout?.(30_000),
      );
      if (
        !website.trim() &&
        (!isRec(result) || !str(result.id)?.trim() || result.state !== "pending")
      ) {
        throw new ApiError(502, null);
      }
    },
    async uploadReviewMedia(reviewId, file, uploadToken) {
      const res = await doFetch(
        `${origin}/v1/${pk}/reviews/${encodeURIComponent(reviewId)}/media`,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": file.type || "application/octet-stream",
            ...(uploadToken ? { "x-upload-token": uploadToken } : {}),
          },
          body: file,
        },
      );
      if (!res.ok) throw new ApiError(res.status, null);
    },
  };
}
