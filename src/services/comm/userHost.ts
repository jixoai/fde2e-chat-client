/** 用户子域 URL 模板（`__USER_HOST_TEMPLATE__`，默认 `https://{username}.user.chat.fde2e.com`） */
export const userHostTemplate = (): string => {
  const template = typeof __USER_HOST_TEMPLATE__ === 'string' ? __USER_HOST_TEMPLATE__.trim() : ''
  return template || 'https://{username}.user.chat.fde2e.com'
}

/** 生成用户子域 URL：`userHostUrl('alice', '/goods/')` */
export const userHostUrl = (username: string, path = '/goods/'): string => {
  const safe = typeof username === 'string' ? username.trim().toLowerCase() : ''
  if (!safe) {
    throw new Error('username 不能为空')
  }
  const base = userHostTemplate().replace('{username}', safe).replace(/\/+$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${base}${normalizedPath}`
}
