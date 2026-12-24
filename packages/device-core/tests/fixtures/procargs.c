#include <stdio.h>
#include <stdlib.h>
#include <sys/sysctl.h>
#include <sys/types.h>

/* Prints the arguments and environment of a process as the kernel gives them (kern.procargs2), one string per line. */
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int mib[3] = { CTL_KERN, KERN_PROCARGS2, atoi(argv[1]) };
  size_t size = 1 << 20;
  char *buffer = malloc(size);
  if (sysctl(mib, 3, buffer, &size, NULL, 0) != 0) { puts("sysctl refused"); return 3; }
  for (size_t i = 0; i < size; i++) putchar(buffer[i] ? buffer[i] : '\n');
  return 0;
}
