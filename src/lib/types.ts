export type Category = 'Fashion' | 'Beauty' | 'Skincare' | 'Footwear' | 'Accessories' | 'Other';
export type ReviewStatus = 'new' | 'shortlisted' | 'rejected';
export interface MonitoredSource {
  id: string; handle: string; name: string; category: Category | 'Mixed';
  platform: 'X' | 'Manual'; active: boolean; lastChecked: string;
  postsToday: number; avatarColor: string;
}
export interface MonitoredPost {
  id: string; sourceId: string; sourceHandle: string; sourceName: string;
  text: string; url: string; createdAt: string; category: Category;
  likes: number; reposts: number; replies: number; imageUrl?: string;
  productLinks: string[]; status: ReviewStatus; productName?: string;
  merchant?: string; price?: string; isDemo: boolean;
}
