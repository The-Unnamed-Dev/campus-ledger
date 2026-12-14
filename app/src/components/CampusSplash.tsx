import { Image, StatusBar, StyleSheet, View } from 'react-native';
import campusTile from '../assets/splash-c-campus-tile-v3.png';
import { lightHomeColors } from '../theme/homeColors';

export function CampusSplash({ signingOut = false }: { signingOut?: boolean }) {
  return (
    <View style={[StyleSheet.absoluteFill, styles.screen]} accessible
      accessibilityRole="progressbar" accessibilityState={{ busy: true }}
      accessibilityLabel={signingOut ? '正在退出登录' : '正在打开首页'}
      accessibilityHint={signingOut ? '请等待本机会话清理完成' : '请等待首页内容加载完成'}>
      <StatusBar barStyle="dark-content" />
      <Image testID="campus-splash-art" source={campusTile} resizeMode="cover" style={styles.image}
        accessibilityIgnoresInvertColors accessible={false} importantForAccessibility="no" />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: lightHomeColors.background },
  image: { width: '100%', height: '100%' },
});
