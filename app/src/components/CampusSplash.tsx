import { Image, StyleSheet, View } from 'react-native';
import campusTile from '../assets/splash-c-campus-tile-v3.png';
import { lightHomeColors } from '../theme/homeColors';

export function CampusSplash() {
  return (
    <View style={[StyleSheet.absoluteFill, styles.screen]} accessible
      accessibilityRole="progressbar" accessibilityState={{ busy: true }} accessibilityLabel="正在打开首页">
      <Image source={campusTile} resizeMode="cover" style={styles.image}
        accessible={false} importantForAccessibility="no" />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: lightHomeColors.background },
  image: { width: '100%', height: '100%' },
});
