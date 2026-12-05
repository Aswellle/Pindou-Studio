/**
 * 退出登录的统一出口:先 global(吊销服务器上该账号的全部会话),失败后再做一次 local。
 *
 * auth-js 2.119 起,global 登出只有在服务器确认之后才清除本机会话 —— 网络失败时会话
 * 原样留在存储里,界面虽然退出了,下次打开页面却又恢复成已登录。本仓库的约定是
 * 「服务端失败也清本地状态」:共用电脑上必须退得掉,所以 global 失败后一定再清本机;
 * 没能在服务器上吊销的会话留给 token 自然过期。
 *
 * @param {{ auth: { signOut: (options?: { scope?: 'global' | 'local' | 'others' }) => Promise<{ error?: Error | null }> } }} client
 * @returns {Promise<{ error: Error | null }>} global 登出的错误,调用方据此留可观测信号
 */
export async function signOutEverywhere(client) {
  let error = null
  try {
    const result = await client.auth.signOut()
    error = result?.error ?? null
  } catch (err) {
    error = err
  }
  if (error) await client.auth.signOut({ scope: 'local' })
  return { error }
}
