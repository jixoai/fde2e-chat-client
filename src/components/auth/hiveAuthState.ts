import { create } from 'zustand'

export const useHiveAuthDialog = create<{
  loginOpen: boolean
  accountOpen: boolean
}>(() => ({ loginOpen: false, accountOpen: false }))

export const openHiveLogin = () => useHiveAuthDialog.setState({ loginOpen: true, accountOpen: false })
export const closeHiveLogin = () => useHiveAuthDialog.setState({ loginOpen: false })
export const openHiveAccount = () =>
  useHiveAuthDialog.setState({ accountOpen: true, loginOpen: false })
export const closeHiveAccount = () => useHiveAuthDialog.setState({ accountOpen: false })

/** 积分展示：整数积分（数值已由 availablePoints 换算为剩余；文案统一称「积分」） */
export const formatBalance = (cents: number): string => `${cents} 积分`
