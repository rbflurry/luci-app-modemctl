# SPDX-License-Identifier: Apache-2.0

include $(TOPDIR)/rules.mk

LUCI_TITLE:=LuCI modem control: SMS, SIM slots, TTL, band locking and cell info (ModemManager)
LUCI_DEPENDS:=+luci-base +rpcd-mod-ucode +modemmanager
LUCI_PKGARCH:=all

PKG_LICENSE:=Apache-2.0
PKG_VERSION:=1.1.0
PKG_RELEASE:=1

define Package/luci-app-modemctl/conffiles
/etc/config/modemctl
/etc/modemctl/
endef

define Package/luci-app-modemctl/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	chmod 0755 /usr/libexec/modemctl/sim-switch.sh /usr/libexec/modemctl/scan.sh \
		/usr/libexec/modemctl/qscan.lua /etc/init.d/modemctl
	if [ -f /etc/uci-defaults/90-luci-app-modemctl ]; then
		( . /etc/uci-defaults/90-luci-app-modemctl ) && rm -f /etc/uci-defaults/90-luci-app-modemctl
	fi
	rm -f /tmp/luci-indexcache* 2>/dev/null
	rm -rf /tmp/luci-modulecache/ 2>/dev/null
	/etc/init.d/modemctl enable
	/etc/init.d/modemctl start
	# rpcd loads ucode plugins only at startup; this signs current LuCI users out
	/etc/init.d/rpcd restart
}
exit 0
endef

define Package/luci-app-modemctl/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	/etc/init.d/modemctl stop 2>/dev/null
	/etc/init.d/modemctl disable 2>/dev/null
	# The TTL rule is generated, so the package manager does not remove it
	if [ -f /usr/share/nftables.d/chain-pre/mangle_postrouting/10-modemctl-ttl.nft ]; then
		rm -f /usr/share/nftables.d/chain-pre/mangle_postrouting/10-modemctl-ttl.nft
		fw4 -q reload 2>/dev/null
	fi
}
exit 0
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
