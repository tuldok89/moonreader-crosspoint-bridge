export interface CrossPointProgressItem {
  document: string;
  title: string | null;
  author: string | null;
  filename: string | null;
  percentage: number;
  progress: string;
  device_id: string;
  device: string;
  timestamp: number;
}

export interface CrossPointProgressListResponse {
  items: CrossPointProgressItem[];
  next: string | null;
}

export interface CrossPointKosyncProgress {
  document: string;
  progress: string;
  percentage: number;
  device: string;
  device_id: string;
  timestamp: number;
}

export interface CrossPointPutMetadata {
  filename?: string;
  title?: string;
  authors?: string;
}

export interface CrossPointPutProgressInput {
  document: string;
  progress: string;
  percentage: number;
  metadata?: CrossPointPutMetadata;
}

export interface CrossPointPutProgressResponse {
  document: string;
  timestamp: number;
}
