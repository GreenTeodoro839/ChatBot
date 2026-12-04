import { createAutoMemoryStore, type AutoMemoryStore } from '../src/memory/auto-store.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'

/**
 * 只测联网和沙箱的用例显式关掉自动记忆，工具列表保持和加入记忆之前一致。
 * 记忆自己的用例不调用它，按默认开启的状态跑。
 */
export const disabledAutoMemory = async (dataDir: string): Promise<AutoMemoryStore> => {
  const store = createAutoMemoryStore(userDir(dataDir, ANONYMOUS_USER_ID))
  await store.setEnabled(false, [])
  return store
}
