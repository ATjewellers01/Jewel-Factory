import { kickBulkWorker } from '@/lib/bulk-worker';

// Resume any bulk-upload items left QUEUED/PROCESSING by a restart.
setTimeout(() => void kickBulkWorker(), 5000);
