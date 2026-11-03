export type ResolvedUser = { id: string; username: string; displayName: string };
export type SocialPost = { id: string; text: string; createdAt: string; authorUsername: string; likes: number; reposts: number; replies: number; quotes: number; isReply: boolean; urls: string[]; media: Array<{ mediaKey: string; type: string; url?: string }> };
export type FetchPostsResult = { posts: SocialPost[]; nextCursor?: string; apiUsage: { requests: number; returnedPosts: number; rateLimitRemaining?: number; rateLimitResetAt?: string } };
export interface SocialSourceProvider {
  resolveUser(username: string): Promise<ResolvedUser>;
  fetchPosts(params: { username: string; sinceId?: string }): Promise<FetchPostsResult>;
}
