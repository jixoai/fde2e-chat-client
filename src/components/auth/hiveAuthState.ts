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

/** Format cents as a dollar string for balance displays. */
export const formatBalance = (cents: number): string => `$${(cents / 100).toFixed(2)}`
